"""Which private app each private caller of the Model Router is (model_callers.py), on synthetic applications."""

import tempfile
import unittest
from pathlib import Path

import model_callers

PLATFORM = 'target = "cloudflare"\n[platform]\nprofile = "owner-app"\nstate = "stateless"\n[platform.switcher]\n'
PLACE = 'group = "research"\norder = {}\n'
SERVICE = '[[services]]\nbinding = "MODEL_ROUTER"\nservice = "{}"\nentrypoint = "Inference"\nprops = {{ app = "{}" }}\n'
ENTRIES = [
    {"id": app, "group": "apps", "url": f"https://{app}.example/"} for app in ("alpha", "beta", "delta", "gamma")
]


class PrivateCallers(unittest.TestCase):
    def test_each_caller_one_app_presents_names_that_app_s_page(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)

            def write(name: str, text: str) -> None:
                path = root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(text)

            write("alpha/app.toml", PLATFORM + PLACE.format(1))
            write("alpha/gateway/wrangler.toml", SERVICE.format("model-router", "jobs"))
            write("beta/app.toml", PLATFORM + PLACE.format(2))
            write("beta/wrangler.toml", SERVICE.format("model-router", "app") + SERVICE.format("other", "elsewhere"))
            write("delta/app.toml", PLATFORM + PLACE.format(3))
            write("delta/wrangler.toml", 'name = "delta"\n')
            rows = [{"caller": "app", "entry": "beta"}, {"caller": "jobs", "entry": "alpha"}]
            self.assertEqual(model_callers.private_callers(root, ENTRIES), rows)
            # An app outside the switcher has no page to name.
            write("gamma/app.toml", PLATFORM + 'opt_out = "third_party_ui"\nnote = "自带界面"\n')
            write("gamma/wrangler.toml", SERVICE.format("model-router", "quiet"))
            self.assertEqual(model_callers.private_callers(root, ENTRIES), rows)
            # A caller two apps present names neither.
            write("delta/wrangler.toml", SERVICE.format("model-router", "app"))
            self.assertEqual(model_callers.private_callers(root, ENTRIES), rows[1:])


if __name__ == "__main__":
    unittest.main()
