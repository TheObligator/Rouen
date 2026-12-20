"""Generate temporary independent encodes and compare the decoded output on a connected Android test device."""
from pathlib import Path
import random
import struct
import subprocess
import tempfile
import sys

ROOT = Path(__file__).resolve().parents[1]


def main():
    rng = random.Random(13053)
    # Band-limited noise with unique timing markers. The edit is deliberately
    # between Opus packets and between FLAC blocks.
    raw = [rng.randint(-12000, 12000) for _ in range(48000 * 4 + 8)]
    samples = [sum(raw[i:i + 8]) // 8 + (12000 if i % 11999 == 0 else 0)
               for i in range(48000 * 4)]
    audio = struct.pack("<%dh" % len(samples), *samples)
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory)
        (path / "reference.pcm").write_bytes(audio)
        for name, start in [("first", 0), ("second", 1067)]:
            for ext, codec in [("ogg", ["-c:a", "libopus", "-b:a", "256k", "-page_duration", "100000"]),
                               ("flac", ["-c:a", "flac"])]:
                subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "s16le", "-ar", "48000",
                                "-ac", "1", "-i", "pipe:0", *codec, str(path / (name + "." + ext))],
                               input=audio[start * 2:], check=True)
        version = subprocess.check_output([sys.executable, "-B", ".github/scripts/android_release.py", "version"],
                                          cwd=ROOT, text=True)
        stamp = dict(line.split("=", 1) for line in version.splitlines())
        subprocess.run(["./gradlew", ":player:connectedDebugAndroidTest",
                        "-ProuenVersionName=" + stamp["version"], "-ProuenVersionCode=" + stamp["code"],
                        "-ProuenPcmFixtures=" + directory,
                        "-Pandroid.testInstrumentationRunnerArguments.class=app.rouen.android.ContinuousOutputTest"],
                       cwd=ROOT / "android", check=True)


if __name__ == "__main__":
    main()
