"""Extract small JPEG observations from files in the authenticated bridge cache."""

import base64
import io
import json
import os
import subprocess
import sys
import tempfile

from PIL import Image


def frame(file):
    with Image.open(file) as image:
        image.thumbnail((768, 768))
        data = io.BytesIO()
        image.convert("RGB").save(data, format="JPEG", quality=78)
    return {"mime": "image/jpeg", "data": base64.b64encode(data.getvalue()).decode("ascii")}


def video_frames(file):
    import imageio_ffmpeg

    with tempfile.TemporaryDirectory(prefix="surfcore-wechat-video-") as folder:
        for position in (0, 3, 8):
            target = os.path.join(folder, f"frame-{position}.jpg")
            result = subprocess.run(
                [imageio_ffmpeg.get_ffmpeg_exe(), "-nostdin", "-loglevel", "error", "-ss", str(position),
                 "-i", file, "-an", "-frames:v", "1", "-vf", "scale=768:768:force_original_aspect_ratio=decrease", target],
                capture_output=True, timeout=4, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            if result.returncode == 0 and os.path.isfile(target):
                yield frame(target)


def main(kind, files):
    output = []
    for file in files:
        try:
            if kind == "video":
                output.extend(video_frames(file))
            elif kind == "image":
                output.append(frame(file))
        except (OSError, ValueError, subprocess.TimeoutExpired, Image.DecompressionBombError):
            continue
    print(json.dumps(output[:3]))


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2:5])
