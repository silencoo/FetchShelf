import shutil
import subprocess
from io import BytesIO
from os import name as os_name
from types import SimpleNamespace
from urllib.parse import urlencode

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

from src.application.main_server import APIServer
from src.webui import video_preview as previews
from src.webui.video_preview import preview_metadata


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="requires ffmpeg")
def test_video_thumbnail_uses_file_permissions_and_tracks_replacements(tmp_path, monkeypatch):
    monkeypatch.setenv("FETCHSHELF_API_TOKEN", "fixture")
    server = APIServer.__new__(APIServer)
    server.server = FastAPI()
    server.parameter = SimpleNamespace(root=tmp_path)
    server.setup_routes()
    client = TestClient(server.server)
    filename = r"short\(demo).mp4" if os_name != "nt" else "short.mp4"
    path = tmp_path / filename
    subprocess.run([
        "ffmpeg", "-v", "error",
        "-f", "lavfi", "-i", "color=red:s=360x640:d=0.4",
        "-f", "lavfi", "-i", "color=blue:s=360x640:d=0.8",
        "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0", "-c:v", "mpeg4", str(path),
    ], check=True)
    url = "/ui/api/file?" + urlencode({"scope": "download", "path": filename})
    seek_preview = "/ui/api/feed/thumb?" + urlencode({"path": filename, "at_ms": 800})
    assert client.get(url + "&thumbnail=true").status_code == 403
    assert client.get(seek_preview).status_code == 403
    client.headers["token"] = "fixture"
    media = client.get(url, headers={"Range": "bytes=0-1"})
    assert media.status_code == 206
    assert media.content == path.read_bytes()[:2]
    preview = client.get(url + "&thumbnail=true")
    assert preview.status_code == 200
    assert preview.headers["content-type"] == "image/jpeg"
    with Image.open(BytesIO(preview.content)) as image:
        assert image.size == (270, 480)
        assert image.getpixel((0, 0))[0] > 200
    frame = client.get(seek_preview)
    assert frame.status_code == 200
    with Image.open(BytesIO(frame.content)) as image:
        assert image.getpixel((0, 0))[2] > 200
    assert client.get(seek_preview, headers={"if-none-match": frame.headers["etag"]}).status_code == 304
    assert client.get(seek_preview.replace("800", "-1")).status_code == 422
    if shutil.which("ffprobe"):
        assert {key: preview_metadata(path)[key] for key in ("width", "height")} == {
            "width": 360, "height": 640,
        }
    assert client.get(url).content == path.read_bytes()
    path.write_bytes(b"broken video")
    assert client.get(url + "&thumbnail=true").status_code == 422
    assert "width" not in preview_metadata(path)
    assert client.get("/ui/api/file", params={"path": "../outside.mp4", "thumbnail": "true"}).status_code == 400


def test_color_correction_changes_only_reserved_fields():
    stream = {"codec_name": "h264", "color_space": "bt709", "color_primaries": "unknown"}
    assert not previews._reserved_color_filter(stream)
    stream["color_space"] = "reserved"
    assert previews._reserved_color_filter(stream) == "h264_metadata=matrix_coefficients=1"
    stream.update(codec_name="hevc", color_primaries="reserved")
    assert previews._reserved_color_filter(stream) == (
        "hevc_metadata=matrix_coefficients=1:colour_primaries=1"
    )
    stream["codec_name"] = "vp9"
    assert not previews._reserved_color_filter(stream)


@pytest.mark.skipif(
    not shutil.which("ffmpeg") or not shutil.which("ffprobe"), reason="requires FFmpeg tools"
)
@pytest.mark.parametrize("decoder", ["color", "opencv"])
def test_preview_fallbacks_preserve_source_seek_and_cache(tmp_path, monkeypatch, decoder):
    if decoder == "opencv":
        pytest.importorskip("cv2")
    encoders = subprocess.check_output(["ffmpeg", "-v", "error", "-encoders"])
    if b"libx264 " not in encoders:
        pytest.skip("requires libx264")
    path = tmp_path / "colors.mp4"
    subprocess.run([
        "ffmpeg", "-v", "error",
        "-f", "lavfi", "-i", "color=red:s=360x640:d=0.4",
        "-f", "lavfi", "-i", "color=blue:s=360x640:d=1.2",
        "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0",
        "-c:v", "libx264", "-g", "25", "-sc_threshold", "0",
        "-bsf:v", "h264_metadata=matrix_coefficients=3:colour_primaries=3", str(path),
    ], check=True)
    before = path.read_bytes()
    stat = path.stat()
    calls = []

    def run(command, **kwargs):
        calls.append(command[0])
        if command[0] == "ffmpeg" and "-vf" in command and "pipe:0" not in command:
            raise subprocess.CalledProcessError(234, command)
        if command[0] == "ffprobe":
            # Some FFmpeg versions sanitize reserved values during probing.
            return subprocess.CompletedProcess(command, 0, stdout=(
                b'{"streams":[{"codec_name":"h264","color_space":"reserved",'
                b'"color_primaries":"reserved"}]}'
            ))
        if "-bsf:v" in command and decoder == "opencv":
            raise subprocess.CalledProcessError(1, command)
        return subprocess.run(command, **kwargs)

    monkeypatch.setattr(previews, "run", run)
    for second, channel in ((0, 0), (0.8, 2)):
        args = (path, stat.st_mtime_ns, stat.st_size, second)
        data = previews.video_preview(*args)
        with Image.open(BytesIO(data)) as image:
            assert image.format == "JPEG"
            assert image.size == (270, 480)
            assert image.getpixel((0, 0))[channel] > 200
        count = len(calls)
        assert previews.video_preview(*args) == data
        assert len(calls) == count
    assert (previews.sys.executable in calls) == (decoder == "opencv")
    assert path.stat().st_mtime_ns == stat.st_mtime_ns
    assert path.read_bytes() == before


@pytest.mark.skipif(os_name == "nt", reason="literal backslashes require a POSIX filesystem")
def test_file_resolves_literal_backslashes_before_legacy_windows_paths(tmp_path, monkeypatch):
    monkeypatch.setenv("FETCHSHELF_API_TOKEN", "fixture")
    server = APIServer.__new__(APIServer)
    server.server = FastAPI()
    server.parameter = SimpleNamespace(root=tmp_path)
    server.setup_routes()
    client = TestClient(server.server, headers={"token": "fixture"})

    (tmp_path / "clips").mkdir()
    (tmp_path / "clips" / "sample.mp4").write_bytes(b"nested file")
    literal = tmp_path / r"clips\sample.mp4"
    literal.write_bytes(b"literal file")
    params = {"path": literal.name}
    assert client.get("/ui/api/file", params=params).content == b"literal file"
    literal.unlink()
    assert client.get("/ui/api/file", params=params).content == b"nested file"
    assert client.get("/ui/api/file", params={"path": r"..\outside.mp4"}).status_code == 400
