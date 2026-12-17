"""Publish the fork's signed ARM64 app. GitHub Latest belongs to the server."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
from urllib.parse import quote
import zipfile

REPO = "TheObligator/Rouen"
CURRENT = "android-current"
APK = "rouen-android.apk"
FEED = "rouen-android.json"
TITLE = "Rouen for Android "
# The installed 2.0.9.1 APK uses the repository's public debug key.
CERT = "262764cb97689a50a2cb1d8145577845b1f3a60d532af7e582eb9684766607ea"


def version_code(version):
    match = re.fullmatch(r"(\d+)\.(\d+)\.(\d+)(?:-(beta|t)(\d+))?", version)
    if not match:
        raise ValueError("Unexpected Android version " + version)
    major, minor, patch = map(int, match.group(1, 2, 3))
    kind, n = match[4], int(match[5] or 0)
    if (major > 20 or minor > 99 or patch > 999 or
            (kind == "t" and not 1 <= n <= 898) or (kind == "beta" and not 1 <= n <= 99)):
        raise ValueError("Android version out of range " + version)
    suffix = n if kind == "beta" else 100 + n if kind == "t" else 999
    return major * 100_000_000 + minor * 1_000_000 + patch * 1000 + suffix


def manifest(version, digest):
    return dict(version=version, sha256=digest,
                url=f"https://github.com/{REPO}/releases/download/android-{version}/{APK}")


def obtainium_link():
    settings = dict(includePrereleases=False, fallbackToOlderReleases=True,
                    filterReleaseTitlesByRegEx="^" + TITLE, sortMethodChoice="date",
                    versionExtractionRegEx="^android-(.+)$", matchGroupToUse="$1")
    app = dict(id="app.rouen.android", url=f"https://github.com/{REPO}",
               author=REPO.split("/")[0], name="Rouen", additionalSettings=json.dumps(settings))
    return "https://apps.obtainium.imranr.dev/redirect?r=obtainium://app/" + quote(json.dumps(app), safe="")


def verify_order(version, previous):
    old = previous["version"]
    code = 200010001 if old == "2.0.9.1" else version_code(old)
    if version_code(version) < code or (version_code(version) == code and version != old):
        raise ValueError(f"Refusing to replace {old} with {version}")


def output(*args):
    return subprocess.check_output(args, text=True).strip()


def check_apk(apk, version, sdk):
    tools = Path(sdk) / "build-tools" / "36.0.0"
    cert = output(tools / "apksigner", "verify", "--print-certs", apk)
    if f"Signer #1 certificate SHA-256 digest: {CERT}" not in cert.splitlines():
        raise ValueError("APK signer changed")
    package = output(tools / "aapt", "dump", "badging", apk).splitlines()[0]
    if not package.startswith(f"package: name='app.rouen.android' versionCode='{version_code(version)}' versionName='{version}'"):
        raise ValueError("Wrong app or version: " + package)
    with zipfile.ZipFile(apk) as files:
        for name in ("lib/arm64-v8a/libmusicdnet.so", "lib/arm64-v8a/libopusV2JNI.so", "assets/page/index.html"):
            if files.getinfo(name).file_size == 0:
                raise ValueError("Empty APK component " + name)


def release(*args):
    return output("gh", "release", *args, "--repo", REPO)


def api(path):
    return json.loads(output("gh", "api", f"repos/{REPO}/{path}"))


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def publish(version, source, folder):
    commit = os.environ["GITHUB_SHA"]
    tag = "android-" + version
    title = TITLE + version
    notes = (f"[Track Rouen in Obtainium]({obtainium_link()})\n\n"
             "ARM64 companion app for the Rouen fork. Uses the existing public debug signing key for "
             "in-place upgrades. Install only from a trusted source.")
    apk, feed = folder / APK, folder / FEED
    sdk = os.environ["ANDROID_HOME"]
    check_apk(source, version, sdk)
    current = api("releases/tags/" + CURRENT)
    if not current["prerelease"]:
        raise ValueError("The rolling Android feed must remain a pre-release")
    if any(a["name"] == FEED for a in current["assets"]):
        old = json.loads(release("download", CURRENT, "--pattern", FEED, "--output", "-"))
    else:
        # An interrupted --clobber can leave the feed missing. Recover its last version from the title.
        old = {"version": current["name"].removeprefix(TITLE)}
    verify_order(version, old)
    # Do not publish an obsolete build. A later server-only push can safely coexist.
    head = api("commits/obligator")["sha"]
    if head != commit:
        output("git", "fetch", "--depth=1", "origin", head)
        output("git", "diff", "--exit-code", "--quiet", commit, head, "--", "android",
               ":(exclude)android/lite", "musicdnet", "public", ".github/workflows/android.yml",
               ".github/scripts/android_release.py", ".github/scripts/test_android_release.py")
    if output("git", "ls-remote", "origin", "refs/tags/" + tag):
        # A rerun can repair an interrupted feed update. Never replace the versioned APK.
        if api("git/ref/tags/" + tag)["object"]["sha"] != commit:
            raise ValueError("Version already published from another commit. Bump package.json.")
        release("download", tag, "--pattern", APK, "--dir", folder)
        check_apk(apk, version, sdk)
    else:
        shutil.copyfile(source, apk)
        feed.write_text(json.dumps(manifest(version, sha(apk))) + "\n")
        release("create", tag, apk, feed, "--target", commit, "--latest=false", "--title", title, "--notes", notes)
    data = manifest(version, sha(apk))
    if json.loads(release("download", tag, "--pattern", FEED, "--output", "-")) != data:
        raise ValueError("Versioned manifest mismatch")
    feed.write_text(json.dumps(data) + "\n")
    # Keep the old fixed APK link. The manifest points to the versioned file so
    # an installed app with the previous manifest can still fetch its matching APK.
    for file in (apk, feed):
        release("upload", CURRENT, file, "--clobber")
    release("edit", CURRENT, "--title", title, "--notes", notes)
    for name in (CURRENT, tag):
        info = api("releases/tags/" + name)
        digests = {asset["name"]: asset["digest"] for asset in info["assets"]}
        for file in (apk, feed):
            if digests[file.name] != "sha256:" + sha(file):
                raise ValueError(f"Upload mismatch for {name}/{file.name}")
    print(json.dumps(data))


if __name__ == "__main__":
    version = json.loads(Path("package.json").read_text())["version"]
    if sys.argv[1:] == ["version"]:
        print("version=" + version)
        print("code=" + str(version_code(version)))
    elif len(sys.argv) == 3 and sys.argv[1] == "publish":
        with tempfile.TemporaryDirectory() as folder:
            publish(version, Path(sys.argv[2]), Path(folder))
    else:
        sys.exit("Use version or publish <apk>")
