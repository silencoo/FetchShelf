import sys
from functools import lru_cache
from io import BytesIO
from json import loads
from os import stat_result
from pathlib import Path
from subprocess import DEVNULL, PIPE, SubprocessError, run
from time import monotonic

from .files import IMAGE_SUFFIXES, VIDEO_SUFFIXES

_FORMATS = "mov,matroska,webm,avi,flv"
_LOCAL_INPUT = ["-protocol_whitelist", "file", "-format_whitelist", _FORMATS]
_FFMPEG = ["ffmpeg", "-nostdin", "-loglevel", "error"]
_SCALE = "scale=480:480:force_original_aspect_ratio=decrease"


def preview_revision(stat: stat_result) -> str:
    return f"{stat.st_mtime_ns:x}-{stat.st_size:x}"


def preview_metadata(path: Path) -> dict[str, int | str]:
    stat = path.stat()
    dimensions = _preview_dimensions(path, stat.st_mtime_ns, stat.st_size)
    metadata: dict[str, int | str] = {"version": preview_revision(stat)}
    if dimensions:
        width, height = dimensions
        metadata.update(width=width, height=height)
    return metadata


@lru_cache(maxsize=4096)
def _preview_dimensions(path: Path, mtime_ns: int, size: int) -> tuple[int, int] | None:
    from PIL import Image

    try:
        if path.suffix.lower() in IMAGE_SUFFIXES:
            with Image.open(path) as image:
                width, height = image.size
                if image.getexif().get(274) in (5, 6, 7, 8):
                    width, height = height, width
                return width, height
        if path.suffix.lower() in VIDEO_SUFFIXES:
            result = run(
                [
                    "ffprobe", "-v", "error", *_LOCAL_INPUT,
                    "-select_streams", "v:0",
                    "-show_entries", "stream=width,height:stream_side_data=rotation",
                    "-of", "json", str(path),
                ],
                stdout=PIPE, stderr=DEVNULL, timeout=1, check=True,
            )
            for stream in loads(result.stdout).get("streams", []):
                width, height = stream.get("width", 0), stream.get("height", 0)
                for side_data in stream.get("side_data_list", []):
                    if abs(side_data.get("rotation", 0)) % 180 == 90:
                        width, height = height, width
                        break
                if width > 0 and height > 0:
                    return width, height
    except (Image.DecompressionBombError, OSError, SubprocessError, SyntaxError, ValueError):
        pass
    return None


def _reserved_color_filter(stream: dict) -> str:
    codec = stream.get("codec_name")
    if codec not in ("h264", "hevc"):
        return ""
    fields = []
    if stream.get("color_space") == "reserved":
        fields.append("matrix_coefficients=1")
    if stream.get("color_primaries") == "reserved":
        fields.append("colour_primaries=1")
    return f"{codec}_metadata={':'.join(fields)}" if fields else ""


def _remaining(deadline: float) -> float:
    seconds = deadline - monotonic()
    if seconds <= 0:
        raise ValueError("Video preview timed out.")
    return seconds


def _jpeg(args: list[str], deadline: float, *, data: bytes | None = None, start: float = 0) -> bytes:
    filters = f"trim=start={start},{_SCALE}" if start else _SCALE
    result = run(
        [
            *_FFMPEG, *args, "-map", "0:v:0", "-frames:v", "1", "-vf", filters,
            "-threads", "1", "-c:v", "mjpeg", "-q:v", "4",
            "-f", "image2pipe", "pipe:1",
        ],
        input=data, stdout=PIPE, stderr=DEVNULL, timeout=_remaining(deadline), check=True,
    )
    if not result.stdout:
        raise ValueError("No video frame available.")
    return result.stdout


def _color_preview(path: Path, second: float, deadline: float) -> bytes:
    probe = run(
        [
            "ffprobe", "-v", "error", *_LOCAL_INPUT, "-select_streams", "v:0",
            "-show_entries", "stream=codec_name,color_space,color_primaries",
            "-of", "json", str(path),
        ],
        stdout=PIPE, stderr=DEVNULL, timeout=min(2, _remaining(deadline)), check=True,
    )
    streams = loads(probe.stdout).get("streams")
    correction = _reserved_color_filter(streams[0]) if streams else ""
    if not correction:
        return b""

    # FFmpeg 7 rejects reserved values before even a setparams filter can run.
    # Patch only those fields to BT.709 on a bounded in-memory copy. Preserve
    # timestamps so a scrub preview skips frames before the requested time.
    clip = run(
        [
            *_FFMPEG, *_LOCAL_INPUT, "-ss", str(second), "-copyts", "-start_at_zero",
            "-i", str(path), "-map", "0:v:0", "-c:v", "copy", "-bsf:v", correction,
            "-to", str(second + 1), "-fs", "8M", "-f", "matroska", "pipe:1",
        ],
        stdout=PIPE, stderr=DEVNULL, timeout=min(3, _remaining(deadline)), check=True,
    )
    return _jpeg(
        ["-protocol_whitelist", "pipe", "-threads", "1", "-f", "matroska",
         "-copyts", "-i", "pipe:0"],
        deadline, data=clip.stdout, start=second,
    )


@lru_cache(maxsize=192)
def video_preview(path: Path, mtime_ns: int, size: int, second: float = 0) -> bytes:
    """Cache a small JPEG per source revision, without writing into the library."""
    deadline = monotonic() + 12
    try:
        return _jpeg(
            [*_LOCAL_INPUT, *(["-ss", str(second)] if second else []),
             "-threads", "1", "-i", str(path)],
            deadline,
        )
    except (OSError, SubprocessError, ValueError):
        pass
    try:
        if frame := _color_preview(path, second, deadline):
            return frame
    except (OSError, SubprocessError, ValueError):
        pass

    # Isolate OpenCV's process-wide decoder options and enforce the same deadline.
    result = run(
        [
            sys.executable, "-I", "-B", str(Path(__file__).with_name("_opencv_preview.py")),
            str(path), str(second), _FORMATS,
        ],
        stdout=PIPE, stderr=DEVNULL, timeout=_remaining(deadline), check=True,
    )
    if not result.stdout.startswith(b"\xff\xd8"):
        raise ValueError("No video frame available.")
    return result.stdout


@lru_cache(maxsize=256)
def image_preview(path: Path, mtime_ns: int, size: int, width: int = 480) -> bytes:
    """Downscale a photo for grids, so phones never decode full-size originals."""
    from PIL import Image, ImageOps

    try:
        with Image.open(path) as image:
            # DCT scaling makes large JPEGs cheap to decode at thumbnail size.
            image.draft("RGB", (width * 2, width * 2))
            upright = ImageOps.exif_transpose(image)
            upright.thumbnail((width, width * 2))
            output = BytesIO()
            upright.convert("RGB").save(output, "JPEG", quality=80)
    except Image.DecompressionBombError as error:
        raise ValueError("Image is too large to preview.") from error
    return output.getvalue()
