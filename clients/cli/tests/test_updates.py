import json
import unittest
from unittest.mock import patch

from cayapa_cli.updates import candidate, check
from cayapa_cli.jsonio import ClientError


def release(tag, preview=False, draft=False):
    return dict(tag_name=tag, prerelease=preview, draft=draft, assets=[])


class UpdateTests(unittest.TestCase):
    def test_channel_and_numeric_order(self):
        pages = [[release("cli-v1.1.0rc10", True), release("cli-v2.0.0", draft=True)],
                 [release("cli-v1.1.0rc2", True), release("direct-v2.0.0"), release("cli-v1.0.1")]]
        self.assertEqual(candidate(pages,"1.0.0")["tag_name"],"cli-v1.0.1")
        self.assertEqual(candidate(pages,"1.1.0rc1")["tag_name"],"cli-v1.1.0rc10")
        self.assertIsNone(candidate(pages,"1.2.0"))

    def test_corrupt_wheel_never_reaches_installer(self):
        r = release("cli-v1.2.0")
        r["assets"] = [dict(name="cayapa_cli-1.2.0-py3-none-any.whl",state="uploaded",digest="sha256:"+"0"*64,id=11,size=3)]
        with patch("cayapa_cli.updates.github",side_effect=[json.dumps([[r]]),b"bad"]), patch("subprocess.run") as pip:
            with self.assertRaises(ClientError):
                check("1.0.0",apply=True)
            pip.assert_not_called()
