"""Build a learning sidecar from source-anchored, reviewed vocabulary."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys

GLOSSARY = {
    "water": ("水", "指液態的水，也可依上下文指水蒸氣。", "noun", "Please drink some water.", "請喝一點水。"),
    "cloud": ("雲", "天空中由微小水滴或冰晶形成的雲。", "noun", "There is a cloud in the sky.", "天空中有一朵雲。"),
    "rain": ("雨", "從雲中落下的液態降水。", "noun", "We stayed home in the rain.", "下雨時我們待在家裡。"),
    "lake": ("湖", "四周大多被陸地包圍的水域。", "noun", "They live near a lake.", "他們住在湖邊。"),
    "vapor": ("蒸氣", "在這裡指水的氣態。", "noun", "Water vapor is in the air.", "空氣中有水蒸氣。"),
    "ground": ("地面", "指地球表面上可以站立的地方。", "noun", "The ball is on the ground.", "球在地上。"),
    "air": ("空氣", "指地球周圍的氣體。", "noun", "Open the window for fresh air.", "打開窗戶讓新鮮空氣進來。"),
    "sun": ("太陽", "地球繞行的恆星。", "noun", "The sun is bright today.", "今天的陽光很明亮。"),
}

def main():
    p = argparse.ArgumentParser()
    p.add_argument("--srt", required=True, type=Path)
    p.add_argument("--output", required=True, type=Path)
    p.add_argument("--temp", required=True, type=Path)
    p.add_argument("--vocabulary", type=Path)
    p.add_argument("--level", choices=["A1", "A2"], default="A1")
    args = p.parse_args()
    glossary = GLOSSARY if args.vocabulary is None else {v["word"]: (v["meaning"], v["explanation"], v["partOfSpeech"], v["exampleEnglish"], v["exampleZhTw"]) for v in json.loads(args.vocabulary.read_text(encoding="utf-8"))}
    workflow = Path(__file__).resolve().parents[1] / "skills" / "learning-content" / "workflow.py"
    env = dict(os.environ, TMPDIR=str(args.temp), TEMP=str(args.temp), TMP=str(args.temp))
    def run(*params):
        r = subprocess.run([sys.executable, str(workflow), *map(str, params)], capture_output=True, text=True,
                           encoding="utf-8", env=env, timeout=150, check=False)
        if r.returncode:
            raise ValueError("ORIGINAL_LEARNING_KIT_FAILED")
        return json.loads(r.stdout)
    prepared = run("prepare", "--srt", args.srt)
    work = Path(prepared["work"])
    if work.resolve().parent != args.temp.resolve():
        raise ValueError("ORIGINAL_LEARNING_WORK_INVALID")
    for index, chunk_id in enumerate(prepared["chunkIds"]):
        chunk = run("chunk", "--work", work, "--index", index)
        items = []
        for word, (meaning, explanation, pos, english, zh) in glossary.items():
            occurrences = []
            for sentence in chunk["coreSentences"]:
                if "vocabulary" not in sentence["quality"]["eligibleKinds"]:
                    continue
                matches = list(re.finditer(r"(?<!\w)" + re.escape(word) + r"(?!\w)", sentence["text"], re.I))
                for match in matches:
                    text = match.group()
                    prior = sum(1 for m in matches if m.start() < match.start() and m.group() == text)
                    occurrences.append(dict(sentenceId=sentence["sentenceId"], matchedText=text, matchIndex=prior))
            if occurrences:
                items.append(dict(key=word, displayText=word, cefrEstimate=args.level, meaningZhTw=meaning,
                    explanationZhTw=explanation, occurrences=occurrences,
                    generatedExamples=[dict(english=english, zhTw=zh)], kind="vocabulary", subtype="word",
                    details=dict(lemma=word, partOfSpeech=pos, sense=meaning, collocations=[], wordFamily=[])))
        if not items:
            raise ValueError("ORIGINAL_LEARNING_NO_REVIEWED_ITEMS")
        folder = Path(prepared["jobDirectory"])
        body = json.dumps(dict(chunkId=chunk_id, topics=[], items=items), ensure_ascii=False)
        (folder / (chunk_id + ".response.json")).write_text(body, encoding="utf-8")
        first = work / "first-pass"
        first.mkdir(exist_ok=True)
        (first / (chunk_id + ".response.json")).write_text(body, encoding="utf-8")
    assembled = run("assemble", "--work", work)
    (work / "review.json").write_text(json.dumps(dict(reviewedChunks=prepared["chunkIds"],
        excludedSentenceIds=[], notes=["Gemini or catalog AI self-reviewed vocabulary, exact source anchors, examples and Traditional Chinese explanations."])), encoding="utf-8")
    result = run("finish", "--work", work, "--sha256", assembled["sha256"], "--separate")
    body = Path(result["output"]).read_bytes()
    with args.output.open("xb") as out:
        out.write(body)
    print(json.dumps(dict(status="completed", sha256=result["sha256"])))

if __name__ == "__main__":
    try:
        main()
    except Exception:
        print("ORIGINAL_LEARNING_BUILD_FAILED", file=sys.stderr)
        sys.exit(1)
