import copy
import importlib.util
import json
from pathlib import Path
import unittest

spec=importlib.util.spec_from_file_location("vertex_text",Path(__file__).with_name("vertex_text.py"))
mod=importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
DATE="2026-12-16T00:00:00+00:00"
def fixture():
    draft={"category":"Science","facts":[{"id":"f","text":"Plants need water."}],
           "turns":[{"speaker":"Alex","text":"Plants need water.","factIds":["f"],"zhTw":"植物需要水。"}],
           "vocabulary":[],"reviewNotes":"Synthetic fixture only."}
    return {"candidates":[{"finishReason":"STOP","content":{"parts":[{"text":json.dumps(draft)}]},
      "groundingMetadata":{"groundingChunks":[{"web":{"uri":"https://example.org/plants","title":"Test source"}}],
      "groundingSupports":[{"segment":{"text":"Plants need water."},"groundingChunkIndices":[0]}]}}]}
class GroundedTextTests(unittest.TestCase):
    def test_provenance_from_provider_metadata(self):
        result=mod.parse_grounded(fixture(),DATE)
        self.assertEqual(result["facts"][0]["sourceUrls"],["https://example.org/plants"])
        self.assertEqual(result["sources"][0]["retrievedAt"],DATE)
        self.assertNotIn("publishedAt",result["sources"][0])
    def test_no_grounding(self):
        body=fixture()
        del body["candidates"][0]["groundingMetadata"]
        with self.assertRaisesRegex(ValueError,"ORIGINAL_GROUNDING_REQUIRED"):
            mod.parse_grounded(body,DATE)
    def test_unsupported_fact(self):
        body=fixture()
        body["candidates"][0]["groundingMetadata"]["groundingSupports"][0]["segment"]["text"]="Plants need soil."
        with self.assertRaisesRegex(ValueError,"ORIGINAL_FACT_NOT_GROUNDED"):
            mod.parse_grounded(body,DATE)
    def test_truncated(self):
        body=fixture()
        body["candidates"][0]["finishReason"]="MAX_TOKENS"
        with self.assertRaisesRegex(ValueError,"ORIGINAL_TEXT_INCOMPLETE"):
            mod.parse_grounded(body,DATE)
if __name__=="__main__":
    unittest.main()
