import json
import re
import unittest
from unittest.mock import patch
from urllib.parse import unquote

from android_release import version_code, manifest, verify_order, check_apk, obtainium_link


class ReleaseTest(unittest.TestCase):
    def test_obtainium_import(self):
        config = json.loads(unquote(obtainium_link().split("obtainium://app/")[1]))
        self.assertEqual(config["id"], "app.rouen.android")
        self.assertEqual(config["url"], "https://github.com/TheObligator/Rouen")
        options = json.loads(config["additionalSettings"])
        self.assertTrue(options["fallbackToOlderReleases"])
        self.assertFalse(options["includePrereleases"])
        pattern = options["filterReleaseTitlesByRegEx"]
        self.assertRegex("Rouen for Android 2.1.1-t4", pattern)
        self.assertNotRegex("Rouen server bc86cccc9a", pattern)
        self.assertEqual(re.match(options["versionExtractionRegEx"], "android-2.1.1-t4")[1], "2.1.1-t4")

    def test_upgrades_and_bounds(self):
        self.assertEqual(version_code("2.1.1-t3"), 201001103)
        versions = ["2.1.0", "2.1.1-beta99", "2.1.1-t1", "2.1.1-t898", "2.1.1", "2.1.2-beta1"]
        self.assertEqual(list(map(version_code, versions)), sorted(set(map(version_code, versions))))
        for v in ["2.1.1-t899", "2.1.1-beta100", "2.1.1-t0", "2.1.1-rc", "bad", "21.0.0", "2.100.0"]:
            with self.assertRaises(ValueError):
                version_code(v)

    def test_versioned_download_and_retry(self):
        data = manifest("2.1.1-t3", "abcd")
        self.assertEqual(data["url"], "https://github.com/TheObligator/Rouen/releases/download/android-2.1.1-t3/rouen-android.apk")
        self.assertEqual(data["sha256"], "abcd")
        verify_order("2.1.1-t3", {"version": "2.0.9.1"})
        verify_order("2.1.1-t3", data)
        with self.assertRaises(ValueError):
            verify_order("2.1.1-t2", data)

    def test_wrong_signing_cert_rejected(self):
        with patch("android_release.output", return_value="Signer #1 certificate SHA-256 digest: unknown"):
            with self.assertRaises(ValueError):
                check_apk("wrong.apk", "2.1.1-t3", "/sdk")


if __name__ == "__main__":
    unittest.main()
