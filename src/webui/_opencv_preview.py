"""Last-resort JPEG decoder, run in an isolated child by video_preview."""

import os
import sys


def main(path: str, second: float, formats: str) -> None:
    os.environ["OPENCV_FFMPEG_CAPTURE_OPTIONS"] = (
        f"protocol_whitelist;file|format_whitelist;{formats}"
    )
    import cv2

    cv2.setNumThreads(1)
    capture = cv2.VideoCapture(path, cv2.CAP_FFMPEG, [cv2.CAP_PROP_N_THREADS, 1])
    try:
        if second and not capture.set(cv2.CAP_PROP_POS_MSEC, second * 1000):
            raise ValueError("Cannot seek to frame.")
        ok, frame = capture.read()
        if not ok:
            raise ValueError("Cannot decode frame.")
    finally:
        capture.release()

    height, width = frame.shape[:2]
    factor = 480 / max(width, height)
    size = (max(1, round(width * factor)), max(1, round(height * factor)))
    preview = cv2.resize(frame, size, interpolation=cv2.INTER_AREA)
    ok, jpeg = cv2.imencode(".jpg", preview, [cv2.IMWRITE_JPEG_QUALITY, 85])
    if not ok:
        raise ValueError("Cannot encode preview.")
    sys.stdout.buffer.write(jpeg.tobytes())


if __name__ == "__main__":
    main(sys.argv[1], float(sys.argv[2]), sys.argv[3])
