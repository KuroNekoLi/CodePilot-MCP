import 'dart:convert';

import 'package:crypto/crypto.dart';

import '../../subtitles/domain/bilingual_subtitle_splitter.dart';
import '../../subtitles/domain/srt_parser.dart';
import '../../subtitles/domain/subtitle_models.dart';
import '../../subtitles/domain/subtitle_time.dart';

String learningHash(Object value) =>
    sha256.convert(utf8.encode(jsonEncode(value))).toString();
String cueTextHash(String text) => sha256.convert(utf8.encode(text)).toString();

bool isTextBoundary(String text, int offset) {
  if (offset < 0 || offset > text.length) return false;
  if (offset == 0 || offset == text.length) return true;
  final a = text.codeUnitAt(offset - 1), b = text.codeUnitAt(offset);
  return !(a >= 0xd800 && a <= 0xdbff && b >= 0xdc00 && b <= 0xdfff);
}

final _words = RegExp(r'\S+', unicode: true);

final class LearningSpan {
  LearningSpan(this.cueOrdinal, SubtitleCue cue, this.start, this.end)
    : digest = cueTextHash(cue.text),
      rawStartMs = cue.startMs,
      rawEndMs = cue.endMs;
  LearningSpan._extended(LearningSpan previous, this.end)
    : cueOrdinal = previous.cueOrdinal,
      digest = previous.digest,
      rawStartMs = previous.rawStartMs,
      rawEndMs = previous.rawEndMs,
      start = previous.start;
  final int cueOrdinal, rawStartMs, rawEndMs, start, end;
  final String digest;
  Map<String, Object> toJson() => {
    'cueOrdinal': cueOrdinal,
    'cueTextHash': digest,
    'rawStartMs': rawStartMs,
    'rawEndMs': rawEndMs,
    'start': start,
    'end': end,
  };
}

enum SentenceOrigin { unknown, translatedFromChinese, mixedLanguage }

enum SentenceQualityIssue {
  incompleteOrAmbiguous,
  fallbackBoundary,
  uncertainTranscription,
  translatedFromChinese,
  mixedLanguage,
  languageNeutral,
  excessiveLength,
}

final class SentenceQuality {
  SentenceQuality(this.origin, Iterable<SentenceQualityIssue> issues)
    : issues = Set.unmodifiable(issues);
  final SentenceOrigin origin;
  final Set<SentenceQualityIssue> issues;
  bool get lexicalEligible => !issues.any(
    (i) => {
      SentenceQualityIssue.uncertainTranscription,
      SentenceQualityIssue.translatedFromChinese,
      SentenceQualityIssue.mixedLanguage,
      SentenceQualityIssue.languageNeutral,
    }.contains(i),
  );
  bool get grammarEligible => lexicalEligible && issues.isEmpty;
  bool allows(String kind) => switch (kind) {
    'vocabulary' || 'expression' => lexicalEligible,
    'grammar' || 'sentenceAnalysis' => grammarEligible,
    _ => false,
  };
  Map<String, Object> toJson() => {
    'origin': origin.name,
    'issues': issues.map((i) => i.name).toList()..sort(),
    'eligibleKinds': [
      for (final k in [
        'vocabulary',
        'expression',
        'grammar',
        'sentenceAnalysis',
      ])
        if (allows(k)) k,
    ],
  };
}

final class LearningSentence {
  LearningSentence(
    this.id,
    this.text,
    this.uncertain,
    List<LearningSpan> spans, {
    SentenceQuality? quality,
  }) : spans = List.unmodifiable(spans),
       quality =
           quality ??
           SentenceQuality(SentenceOrigin.unknown, [
             if (uncertain) SentenceQualityIssue.incompleteOrAmbiguous,
           ]);
  final String id, text;
  final bool uncertain;
  final SentenceQuality quality;
  final List<LearningSpan> spans;
  Map<String, Object> toJson() => {
    'sentenceId': id,
    'text': text,
    'uncertain': uncertain,
    'sourceSpans': spans.map((s) => s.toJson()).toList(),
  };

  /// Map half-open UTF-16 offsets in normalized text to original cue ranges.
  List<LearningSpan> resolve(List<SubtitleCue> cues, int start, int end) {
    if (start >= end ||
        !isTextBoundary(text, start) ||
        !isTextBoundary(text, end) ||
        text.substring(start, end).trim() != text.substring(start, end)) {
      throw const FormatException('invalidOccurrenceRange');
    }
    final result = <LearningSpan>[];
    var position = 0;
    for (final span in spans) {
      final cue = cues[span.cueOrdinal];
      final raw = cue.text.substring(span.start, span.end);
      for (final token in _words.allMatches(raw)) {
        if (position != 0) position++;
        final tokenEnd = position + token.end - token.start;
        final a = start > position ? start : position;
        final b = end < tokenEnd ? end : tokenEnd;
        if (a < b) {
          _appendSpan(
            result,
            span.cueOrdinal,
            cue,
            span.start + token.start + a - position,
            span.start + token.start + b - position,
          );
        }
        position = tokenEnd;
      }
    }
    if (result.isEmpty || position != text.length) {
      throw const FormatException('unmappedOccurrence');
    }
    return List.unmodifiable(result);
  }
}

void _appendSpan(
  List<LearningSpan> spans,
  int ordinal,
  SubtitleCue cue,
  int start,
  int end,
) {
  if (spans.isNotEmpty &&
      spans.last.cueOrdinal == ordinal &&
      cue.text.substring(spans.last.end, start).trim().isEmpty) {
    spans.add(LearningSpan._extended(spans.removeLast(), end));
    return;
  }
  spans.add(LearningSpan(ordinal, cue, start, end));
}

final class LearningSource {
  LearningSource._(
    List<SubtitleCue> english,
    List<SubtitleCue>? chinese,
    List<int> originalBytes, {
    this.legacyMode = false,
  }) : _originalBytes = List.unmodifiable(originalBytes),
       _chinese = chinese == null ? null : List.unmodifiable(chinese),
       cues = List.unmodifiable(english),
       sentences = List.unmodifiable(_reconstruct(english, legacy: legacyMode)),
       englishAnchorHash = _anchorHash('en', english),
       chineseAnchorHash = chinese == null ? null : _anchorHash('zh', chinese),
       originalBytesHash = sha256.convert(originalBytes).toString() {
    if (sentences.isEmpty) throw const FormatException('emptyEnglishSource');
  }

  factory LearningSource.fromTracks(
    SubtitleTrack english, {
    SubtitleTrack? chinese,
  }) {
    if (!english.isSelected ||
        !_language(english.languageTag, 'en') ||
        (chinese != null &&
            (!chinese.isSelected ||
                !_language(chinese.languageTag, 'zh') ||
                english.ownerId != chinese.ownerId ||
                english.materialId != chinese.materialId))) {
      throw const FormatException('invalidTrackScope');
    }
    _checkEnglish(english.cues);
    return LearningSource._(english.cues, chinese?.cues, english.originalBytes);
  }

  factory LearningSource.fromSrt(List<int> bytes, {List<int>? chineseBytes}) {
    final document = _parseSource(bytes);
    final pair = const BilingualSubtitleSplitter().split(document.cues);
    final english = pair?.english ?? document.cues;
    _checkEnglish(english);
    if (pair != null && chineseBytes != null) {
      throw const FormatException('ambiguousChineseSource');
    }
    final chinese = chineseBytes == null
        ? pair?.chinese
        : _parseSource(chineseBytes).cues;
    if (chinese != null &&
        !chinese.any((cue) => RegExp(r'[\u3400-\u9fff]').hasMatch(cue.text))) {
      throw const FormatException('invalidChineseSource');
    }
    return LearningSource._(english, chinese, bytes);
  }

  final List<int> _originalBytes;
  final List<SubtitleCue>? _chinese;
  final bool legacyMode;
  // Preserve the old v1 reconstruction for exact verification of old sidecars.
  late final LearningSource legacy = legacyMode
      ? this
      : LearningSource._(cues, _chinese, _originalBytes, legacyMode: true);
  final List<SubtitleCue> cues;
  final List<LearningSentence> sentences;
  final String englishAnchorHash, originalBytesHash;
  final String? chineseAnchorHash;
  late final String englishContentHash = learningHash([
    'english-text-v1',
    sentences.map((s) => s.text).join(' '),
  ]);
  Map<String, Object> toJson() => {
    'sourceLanguage': 'en',
    'targetLanguage': 'zh-TW',
    'englishContentHash': englishContentHash,
    'englishAnchorHash': englishAnchorHash,
    'chineseAnchorHash': ?chineseAnchorHash,
    'originalBytesHash': originalBytesHash,
  };

  ({int startMs, int endMs})? playbackRange(
    List<LearningSpan> spans, {
    required int offsetMs,
    int? durationMs,
  }) {
    if (spans.isEmpty) return null;
    var start = spans.first.rawStartMs, end = spans.first.rawEndMs;
    for (final span in spans) {
      if (span.rawStartMs < start) start = span.rawStartMs;
      if (span.rawEndMs > end) end = span.rawEndMs;
    }
    start = subtitleToAudioMs(start, offsetMs);
    end = subtitleToAudioMs(end, offsetMs);
    if (start < 0) start = 0;
    if (durationMs != null && end > durationMs) end = durationMs;
    return end > start ? (startMs: start, endMs: end) : null;
  }
}

SubtitleDocument _parseSource(List<int> bytes) {
  final document = const SrtParser().parse(bytes);
  if (document.warnings.any(
    (w) => !{'missingSequence', 'invalidSequence'}.contains(w.code),
  )) {
    throw const FormatException('invalidSubtitleSource');
  }
  return document;
}

bool _language(String tag, String language) =>
    tag.toLowerCase() == language || tag.toLowerCase().startsWith('$language-');
String _anchorHash(String language, List<SubtitleCue> cues) => learningHash([
  'cue-anchor-v1',
  language,
  for (final cue in cues) [cue.text, cue.startMs, cue.endMs],
]);
void _checkEnglish(List<SubtitleCue> cues) {
  if (cues.isEmpty ||
      !cues.any((cue) => RegExp(r'[A-Za-z0-9]').hasMatch(cue.text)) ||
      cues.any(
        (cue) =>
            cue.startMs < 0 ||
            cue.endMs <= cue.startMs ||
            RegExp(r'[\u3400-\u9fff]').hasMatch(cue.text),
      )) {
    throw const FormatException('invalidOrMixedEnglishSource');
  }
}

final _marker = RegExp(
  r'^\s*(?:\[(?:music|applause|laughter|silence|inaudible|cheering|coughing|sighs?)\]|\((?:music|applause|laughter|silence|inaudible|cheering|coughing|sighs?)\)|♪.*♪)\s*$',
  caseSensitive: false,
);
final _terminal = RegExp(r'''[.!?]+["'”’)\]]*$''');
final _abbreviation = RegExp(
  r'^(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|e\.g|i\.e|etc|[A-Za-z])\.$',
  caseSensitive: false,
);
final _initialism = RegExp(r'^(?:[A-Za-z]\.){2,}$');
bool _endsSentence(String token) =>
    _terminal.hasMatch(token) &&
    !_abbreviation.hasMatch(token) &&
    !_initialism.hasMatch(token);

// Legacy sentence boundaries stay unchanged for existing sidecars.
// A dotted time inside a compound is not necessarily a sentence ending.
final _embeddedTime = RegExp(
  r'(?:^|[^A-Za-z])(?:a\.m\.|p\.m\.)["”’\)\]]*$',
  caseSensitive: false,
);
final _sentenceStarter = RegExp(
  r'^(?:I|We|He|She|They|It|The|This|That|These|Those|Then|And|But|So|What|Why|How|When|Where|Yes|No)\b',
);
final _translation = RegExp(
  r'\[\s*(?:spoken\s+chinese|translated\s+from\s+chinese|chinese\s+(?:speech|translation))\b[^\]]*\]',
  caseSensitive: false,
);
final _anyBracket = RegExp(r'\[[^\]]+\]');
final _neutralCue = RegExp(r'^[\s\d.,%+\-–—:;!?$€£¥()]+$');
final _mixed = RegExp(
  r'[\u3040-\u30ff\u0400-\u04ff\uac00-\ud7af\u3400-\u9fff]',
);

List<LearningSentence> _reconstruct(
  List<SubtitleCue> cues, {
  required bool legacy,
}) {
  final result = <LearningSentence>[];
  var words = <String>[], spans = <LearningSpan>[];
  var uncertain = false;
  var fallbackCarry = false;
  var chars = 0;
  SubtitleCue? previous;
  void flush({bool incomplete = false, bool fallback = false}) {
    if (words.isEmpty) return;
    final text = words.join(' ');
    final cueTexts = legacy
        ? <String>{}
        : spans.map((s) => cues[s.cueOrdinal].text).toSet();
    final translated = !legacy && cueTexts.any(_translation.hasMatch);
    final mixed = !legacy && cueTexts.any(_mixed.hasMatch);
    // Conservative cue-level exclusion: a sentence may cross a marked cue.
    final marked = !legacy && cueTexts.any(_anyBracket.hasMatch);
    final issues = <SentenceQualityIssue>[
      if (uncertain || incomplete) SentenceQualityIssue.incompleteOrAmbiguous,
      if (!legacy && (fallback || fallbackCarry))
        SentenceQualityIssue.fallbackBoundary,
      if (translated) SentenceQualityIssue.translatedFromChinese,
      if (mixed) SentenceQualityIssue.mixedLanguage,
      if (marked && !translated) SentenceQualityIssue.uncertainTranscription,
      if (!legacy && !RegExp(r'[A-Za-z]').hasMatch(text))
        SentenceQualityIssue.languageNeutral,
      if (!legacy && text.length > 1000) SentenceQualityIssue.excessiveLength,
    ];
    result.add(
      LearningSentence(
        's${result.length}',
        text,
        uncertain ||
            incomplete ||
            (!legacy &&
                (fallback || fallbackCarry || translated || mixed || marked)),
        spans,
        quality: SentenceQuality(
          translated
              ? SentenceOrigin.translatedFromChinese
              : mixed
              ? SentenceOrigin.mixedLanguage
              : SentenceOrigin.unknown,
          issues,
        ),
      ),
    );
    words = [];
    spans = [];
    uncertain = false;
    chars = 0;
    fallbackCarry = fallback;
  }

  for (var i = 0; i < cues.length; i++) {
    final cue = cues[i];
    if (previous != null && words.isNotEmpty) {
      if (cue.startMs < previous.startMs ||
          cue.startMs - previous.endMs > 2500) {
        flush(incomplete: true);
      } else if (cue.startMs < previous.endMs) {
        uncertain = true;
      }
    }
    final neutral = !legacy && _neutralCue.hasMatch(cue.text);
    if (neutral) flush(incomplete: true);
    // Bound long unpunctuated multi-cue runs without inventing punctuation.
    if (!legacy && words.isNotEmpty && chars >= 800) {
      flush(incomplete: true, fallback: true);
    }
    var lineStart = 0;
    for (final line in cue.text.split('\n')) {
      if (_marker.hasMatch(line)) {
        flush(incomplete: true);
      } else {
        if (RegExp(r'^\s*(?:>>|[A-Z][A-Z ]{1,30}:)').hasMatch(line)) {
          flush(incomplete: true);
          uncertain = true;
        }
        final tokens = _words.allMatches(line).toList(growable: false);
        for (var index = 0; index < tokens.length; index++) {
          final token = tokens[index];
          words.add(token.group(0)!);
          chars += token.end - token.start + 1;
          _appendSpan(
            spans,
            i,
            cue,
            lineStart + token.start,
            lineStart + token.end,
          );
          final word = token.group(0)!;
          final bare = word.replaceFirst(RegExp(r'''["'”’)\]]+$'''), '');
          final contextual =
              _embeddedTime.hasMatch(word) ||
              (_initialism.hasMatch(bare) &&
                  !{'e.g.', 'i.e.'}.contains(bare.toLowerCase())) ||
              bare.toLowerCase() == 'etc.';
          if (!legacy && contextual) {
            // Look ahead in the same cue or the next cue. Dotted times
            // followed by a lowercase noun are not sentence endings.
            final following = index + 1 < tokens.length
                ? tokens[index + 1].group(0)!
                : (lineStart + line.length + 1 < cue.text.length
                      ? _words
                            .firstMatch(
                              cue.text.substring(lineStart + line.length + 1),
                            )
                            ?.group(0)
                      : i + 1 < cues.length
                      ? _words.firstMatch(cues[i + 1].text)?.group(0)
                      : null);
            if (following == null || _sentenceStarter.hasMatch(following)) {
              // Heuristic boundary; do not treat it as verified grammar.
              flush(incomplete: following != null);
            }
          } else if (_endsSentence(legacy ? word : bare)) {
            flush();
          }
        }
      }
      lineStart += line.length + 1;
    }
    if (neutral) flush();
    previous = cue;
  }
  flush(incomplete: true);
  return result;
}
