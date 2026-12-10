import 'dart:convert';

import 'package:crypto/crypto.dart';
import 'package:english_learning_player/features/learning_content/domain/learning_document.dart';
import 'package:english_learning_player/features/learning_content/domain/learning_schema.dart';
import 'package:english_learning_player/features/learning_content/domain/learning_source.dart';

import '../learning_batch/batch_contract.dart';

import 'package:english_learning_player/features/subtitles/domain/srt_parser.dart';

const kitVersion = 'chatgpt-learning-kit-v1';
const kitProfile = 'chatgpt-general-v1';
const reconstructionPolicy = 'quality-aware-v2';
const distributionVersion = '1.2';
const _validator = LearningContentValidator();

List<int> _sourceBytes(Object? raw) {
  final value = asString(raw);
  if (value.length > (maxBatchSourceBytes * 4 ~/ 3) + 4) {
    batchFail('sourceLimit');
  }
  final bytes = base64Decode(value);
  if (bytes.length > maxBatchSourceBytes) batchFail('sourceLimit');
  return bytes;
}

LearningJson _counts(ValidatedLearningDocument doc) {
  final counts = <String, int>{};
  final levels = <String, int>{};
  var occurrences = 0;
  for (final item in doc.items) {
    counts.update(asString(item['kind']), (v) => v + 1, ifAbsent: () => 1);
    levels.update(
      item['cefrEstimate'] as String? ?? 'unknown',
      (v) => v + 1,
      ifAbsent: () => 1,
    );
    occurrences += asArray(item['occurrences']).length;
  }
  return {
    'items': doc.items.length,
    'byKind': counts,
    'byCefr': levels,
    'occurrences': occurrences,
    'sentences': doc.source.sentences.length,
    'generationKey': doc.generationKey,
  };
}

LearningJson _preflight(LearningSource source, List<int> rawBytes) {
  final counts = <String, int>{};
  final origins = <String, int>{};
  var maxLength = 0;
  var blocked = 0, ambiguous = 0, lexical = 0, grammar = 0;
  var totalChars = 0, ambiguousChars = 0;
  var schemaExceeded = false;
  for (final s in source.sentences) {
    if (s.text.length > maxLength) maxLength = s.text.length;
    totalChars += s.text.length;
    if (!s.quality.lexicalEligible) blocked++;
    if (s.quality.lexicalEligible) lexical++;
    if (s.quality.grammarEligible) grammar++;
    if (s.quality.issues.contains(SentenceQualityIssue.fallbackBoundary) ||
        s.quality.issues.contains(SentenceQualityIssue.excessiveLength) &&
            s.uncertain) {
      ambiguous++;
      ambiguousChars += s.text.length;
    }
    if (s.text.runes.length > 20000 || s.spans.length > 2000) {
      schemaExceeded = true;
    }
    origins.update(s.quality.origin.name, (v) => v + 1, ifAbsent: () => 1);
    for (final issue in s.quality.issues) {
      counts.update(issue.name, (v) => v + 1, ifAbsent: () => 1);
    }
  }
  final raw = const SrtParser().parse(rawBytes);
  final parserWarnings = <String, int>{};
  for (final warning in raw.warnings) {
    parserWarnings.update(warning.code, (v) => v + 1, ifAbsent: () => 1);
  }
  final mixedFirstLines = raw.cues.where((cue) {
    final first = cue.text.split('\n').first.trim();
    return RegExp(r'[A-Za-z]').hasMatch(first) &&
        RegExp(r'[\u3400-\u9fff]').hasMatch(first);
  }).length;
  final reasons = <String>[
    if (schemaExceeded) 'sentenceExceedsSchemaLimit',
    if (source.sentences.length > 20000) 'tooManySentences',
    if (lexical == 0) 'noEligibleEnglish',
    if (ambiguous > 0 &&
        (ambiguous * 4 >= source.sentences.length ||
            ambiguousChars * 4 >= totalChars))
      'severeBoundaryUncertainty',
  ];
  return {
    'status': reasons.isNotEmpty
        ? 'blocked'
        : (counts.isNotEmpty ||
              parserWarnings.isNotEmpty ||
              mixedFirstLines > 0 ||
              source.cues.length != raw.cues.length)
        ? 'reviewRequired'
        : 'ready',
    'reasons': reasons,
    'cueCount': source.cues.length,
    'rawCueCount': raw.cues.length,
    'mixedFirstLineCues': mixedFirstLines,
    'parserWarnings': parserWarnings,
    'sentenceCount': source.sentences.length,
    'maxSentenceUtf16': maxLength,
    'qualityIssues': counts,
    'origins': origins,
    'excludedSentences': blocked,
    'lexicalEligibleSentences': lexical,
    'grammarEligibleSentences': grammar,
    'ambiguousBoundarySentences': ambiguous,
    'ambiguousBoundaryUtf16': ambiguousChars,
    'totalUtf16': totalChars,
    'originNote': 'Unmarked text is unknown provenance; SRT alone cannot verify original audio language.',
  };
}

/// File-free boundary shared by VM and JS. The original App implementation
/// remains the source of truth; no alternate parser, serializer or validator.
LearningJson runKit(LearningJson request) {
  final action = asString(request['action']);
  if (action == 'contract') {
    closed(request, {'action'});
    return {
      'kitVersion': kitVersion,
      'distributionVersion': distributionVersion,
      'schema': jsonDecode(learningSchemaJson),
      'candidateContract': candidateContract(
        asObject(jsonDecode(learningSchemaJson)),
      ),
    };
  }
  final common = {'action', 'srtBase64'};
  final optional = {'chineseBase64', 'profile', 'modelId'};
  switch (action) {
    case 'preflight':
      closed(request, common, {'chineseBase64'});
    case 'prepare':
      closed(request, common, optional);
    case 'assemble':
      closed(request, {
        ...common,
        'jobId',
        'responses',
        'generatedAt',
      }, optional);
    case 'validate':
      closed(request, {...common, 'documentBase64'}, {'chineseBase64'});
    default:
      batchFail('unknownAction');
  }
  final bytes = _sourceBytes(request['srtBase64']);
  final zh = request.containsKey('chineseBase64')
      ? _sourceBytes(request['chineseBase64'])
      : null;
  late final LearningSource source;
  try {
    source = LearningSource.fromSrt(bytes, chineseBytes: zh);
  } on FormatException catch (e) {
    if (action != 'preflight') rethrow;
    final warnings = <String, int>{};
    try {
      for (final warning in const SrtParser().parse(bytes).warnings) {
        warnings.update(warning.code, (v) => v + 1, ifAbsent: () => 1);
      }
    } on SubtitleParseException catch (parseError) {
      warnings[parseError.code] = 1;
    }
    return {
      'kitVersion': kitVersion,
      'status': 'blocked',
      'sourceSha256': sha256.convert(bytes).toString(),
      'reasons': [e.message.toString()],
      'parserWarnings': warnings,
    };
  } on SubtitleParseException catch (e) {
    if (action != 'preflight') batchFail('invalidSourceOrJson');
    return {
      'kitVersion': kitVersion,
      'status': 'blocked',
      'sourceSha256': sha256.convert(bytes).toString(),
      'reasons': [e.code],
      'parserWarnings': {e.code: 1},
    };
  }
  if (action == 'preflight') {
    return {
      'kitVersion': kitVersion,
      'source': source.toJson(),
      ..._preflight(source, bytes),
    };
  }
  if (action == 'validate') {
    final raw = asString(request['documentBase64']);
    if (raw.length > (maxLearningBytes * 4 ~/ 3) + 4) batchFail('payloadLimit');
    final body = base64Decode(raw);
    final doc = _validator.validate(body, source);
    // The App accepts semantic equivalence (e.g. line endings); this exchange
    // kit additionally requires the exact uploaded bytes for provenance.
    if (asObject(doc.json['source'])['originalBytesHash'] !=
        source.originalBytesHash) {
      batchFail('sourceProvenanceMismatch');
    }
    return {
      'kitVersion': kitVersion,
      'source': doc.source.toJson(),
      'sha256': sha256.convert(body).toString(),
      ..._counts(doc),
    };
  }
  final quality = _preflight(source, bytes);
  final reasons = asArray(quality['reasons']);
  if (reasons.isNotEmpty) batchFail(asString(reasons.first));
  final profile = BatchProfile(
    engineVersion: qualityAwareEngineVersion,
    promptVersion: 'learning-prompt-v2',
    analysisProfile: request.containsKey('profile')
        ? asString(request['profile'])
        : kitProfile,
    modelId: request.containsKey('modelId')
        ? asString(request['modelId'])
        : null,
  );
  final jobId = learningHash([
    kitVersion,
    reconstructionPolicy,
    source.originalBytesHash,
    zh == null ? null : sha256.convert(zh).toString(),
    canonical(profile.identity),
  ]);
  final chunks = makeChunks(source, jobId);
  if (action == 'prepare') {
    return {
      'kitVersion': kitVersion,
      'jobId': jobId,
      'source': source.toJson(),
      'profile': profile.identity,
      'chunks': [for (final c in chunks) c.request()],
      'sentenceCount': source.sentences.length,
      'uncertainCount': source.sentences.where((s) => s.uncertain).length,
      'quality': quality,
    };
  }
  if (request['jobId'] != jobId) batchFail('sourceOrPlanChanged');
  final responses = asObject(request['responses']);
  final aggregate = utf8.encode(jsonEncode(responses));
  if (aggregate.length > 8 * 1024 * 1024) batchFail('aggregateCandidateLimit');
  final byChunk = <String, LearningJson>{};
  for (final entry in responses.entries) {
    final value = asObject(entry.value);
    if (utf8.encode(jsonEncode(value)).length > maxLearningBytes) {
      batchFail('candidateLimit');
    }
    byChunk[entry.key] = value;
  }
  final doc = assembleBatch(
    source: source,
    chunks: chunks,
    responses: byChunk,
    profile: profile,
    generatedAt: asString(request['generatedAt']),
    enforceQuality: true,
  );
  final output = utf8.encode(
    '${const JsonEncoder.withIndent('  ').convert(canonical(doc.json))}\n',
  );
  _validator.validate(output, source);
  return {
    'kitVersion': kitVersion,
    'jobId': jobId,
    'sha256': sha256.convert(output).toString(),
    'documentBase64': base64Encode(output),
    ..._counts(doc),
  };
}

String runKitJson(String input) {
  try {
    final result = runKit(asObject(jsonDecode(input)));
    return jsonEncode({'ok': true, 'result': result});
  } on BatchException catch (e) {
    return jsonEncode({'ok': false, 'code': e.code});
  } on LearningValidationException catch (e) {
    return jsonEncode({'ok': false, 'code': e.code, 'path': e.path});
  } on FormatException {
    return jsonEncode({'ok': false, 'code': 'invalidSourceOrJson'});
  } catch (_) {
    // Don't print private subtitle content or internal exception details.
    return jsonEncode({'ok': false, 'code': 'invalidInput'});
  }
}
