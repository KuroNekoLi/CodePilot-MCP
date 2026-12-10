import 'dart:convert';

import 'learning_schema.dart';
import 'learning_source.dart';

typedef LearningJson = Map<String, Object?>;

enum LearningFreshness { current, realign, regenerate, translationChanged }

final class LearningValidationException implements Exception {
  const LearningValidationException(this.code, this.path);
  final String code, path;
  @override
  String toString() => 'LearningValidationException($code at $path)';
}

Never _fail(String code, String path) =>
    throw LearningValidationException(code, path);

final _schema = jsonDecode(learningSchemaJson) as LearningJson;
const maxLearningBytes = 2 * 1024 * 1024;

LearningJson _object(Object? value) => value as LearningJson;
List<Object?> _array(Object? value) => value as List<Object?>;

bool _equal(Object? a, Object? b) {
  if (a is Map && b is Map) {
    return a.length == b.length &&
        a.keys.every((k) => b.containsKey(k) && _equal(a[k], b[k]));
  }
  if (a is List && b is List) {
    return a.length == b.length &&
        List.generate(a.length, (i) => _equal(a[i], b[i])).every((v) => v);
  }
  // Dart JS has different runtimeType representations for integral numbers.
  // Preserve VM int/double distinction without comparing implementation types.
  return a == b && (a is! num || (a is int) == (b is int));
}

/// Deliberately supports only the closed schema vocabulary used by v1.
/// The JSON Schema artifact and this embedded schema are parity-tested.
void _validate(Object? value, LearningJson schema, String path) {
  if (schema['oneOf'] case final List<Object?> variants) {
    var matches = 0;
    for (final variant in variants) {
      try {
        _validate(value, _object(variant), path);
        matches++;
      } on LearningValidationException {
        continue;
      }
    }
    if (matches != 1) _fail('invalidVariant', path);
    return;
  }
  if (schema['enum'] case final List<Object?> values) {
    if (!values.any((v) => _equal(v, value))) _fail('invalidEnum', path);
    return;
  }
  switch (schema['type']) {
    case 'object':
      if (value is! LearningJson) _fail('expectedObject', path);
      final properties = _object(schema['properties']);
      for (final key in _array(schema['required'])) {
        if (!value.containsKey(key)) _fail('missingField', '$path.$key');
      }
      for (final entry in value.entries) {
        if (!properties.containsKey(entry.key)) {
          _fail('unknownField', '$path.*');
        }
        _validate(
          entry.value,
          _object(properties[entry.key]),
          '$path.${entry.key}',
        );
      }
    case 'array':
      if (value is! List<Object?>) _fail('expectedArray', path);
      if (value.length < (schema['minItems'] as int) ||
          value.length > (schema['maxItems'] as int)) {
        _fail('arrayLimit', path);
      }
      for (var i = 0; i < value.length; i++) {
        _validate(value[i], _object(schema['items']), '$path[$i]');
      }
    case 'string':
      if (value is! String) _fail('expectedString', path);
      final pattern = schema['pattern'] as String?;
      if (pattern != null && !RegExp(pattern).hasMatch(value)) {
        _fail('invalidPattern', path);
      }
      final min = schema['minLength'] as int?;
      final max = schema['maxLength'] as int?;
      if ((min != null && value.runes.length < min) ||
          (max != null && value.runes.length > max) ||
          (min != null && min > 0 && value.trim().isEmpty)) {
        _fail('stringLimit', path);
      }
    case 'integer':
      if (value is! int ||
          value < (schema['minimum'] as int) ||
          value > (schema['maximum'] as int)) {
        _fail('integerRange', path);
      }
    case 'boolean':
      if (value is! bool) _fail('expectedBoolean', path);
    default:
      throw StateError('Unsupported schema keyword');
  }
}

Object? _freeze(Object? value) => switch (value) {
  final LearningJson map => Map<String, Object?>.unmodifiable(
    map.map((k, v) => MapEntry(k, _freeze(v))),
  ),
  final List<Object?> list => List<Object?>.unmodifiable(list.map(_freeze)),
  _ => value,
};

/// A portable key is not an authorization key. WP-32.2 scopes it by owner.
String learningItemId(LearningJson item) {
  final details = _object(item['details']);
  return learningHash([
    'learning-item-v1',
    item['kind'],
    item['subtype'],
    item['key'],
    if (item['kind'] == 'vocabulary') ...[
      details['lemma'],
      details['partOfSpeech'],
      details['sense'],
    ],
  ]);
}

final class ValidatedLearningDocument {
  ValidatedLearningDocument._(LearningJson json, this.source)
    : json = _object(_freeze(json));
  final LearningJson json;
  final LearningSource source;

  List<LearningJson> get items =>
      List.unmodifiable(_array(json['items']).map(_object));

  String get generationKey {
    final s = _object(json['source']), g = _object(json['generation']);
    return learningHash([
      'learning-generation-v1',
      json['schemaVersion'],
      s['englishContentHash'],
      s['targetLanguage'],
      s['chineseAnchorHash'],
      g['engineVersion'],
      g['promptVersion'],
      g['analysisProfile'],
      g['modelId'],
    ]);
  }

  /// All successful occurrences are verified against this exact source.
  List<LearningSpan> resolveOccurrence(LearningJson occurrence) {
    final sentence = source.sentences.firstWhere(
      (s) => s.id == occurrence['sentenceId'],
    );
    final start = occurrence['start'] as int, end = occurrence['end'] as int;
    final spans = sentence.resolve(source.cues, start, end);
    if (sentence.text.substring(start, end) != occurrence['matchedText']) {
      _fail('occurrenceTextMismatch', 'occurrence');
    }
    return spans;
  }
}

const qualityAwareEngineVersion = 'codepilot-batch-v2';

final class LearningContentValidator {
  const LearningContentValidator();

  LearningJson decode(List<int> bytes) {
    if (bytes.length > maxLearningBytes) _fail('payloadLimit', 'document');
    late final Object? decoded;
    try {
      decoded = jsonDecode(utf8.decode(bytes, allowMalformed: false));
    } on FormatException {
      _fail('invalidJsonOrUtf8', 'document');
    }
    _validate(decoded, _schema, 'document');
    final json = _object(decoded);
    final timestamp = _object(json['generation'])['generatedAt'] as String;
    final parsed = DateTime.tryParse(timestamp);
    if (parsed == null ||
        !parsed.isUtc ||
        parsed.toIso8601String().substring(0, 19) !=
            timestamp.substring(0, 19)) {
      _fail('invalidTimestamp', 'document.generation.generatedAt');
    }
    return _object(_freeze(json));
  }

  /// Classification is not validation or permission to play stale anchors.
  LearningFreshness freshness(LearningJson json, LearningSource source) {
    final fingerprint = _object(json['source']);
    if (fingerprint['englishContentHash'] != source.englishContentHash &&
        fingerprint['englishContentHash'] != source.legacy.englishContentHash) {
      return LearningFreshness.regenerate;
    }
    if (fingerprint['englishAnchorHash'] != source.englishAnchorHash) {
      return LearningFreshness.realign;
    }
    if (fingerprint['chineseAnchorHash'] != source.chineseAnchorHash) {
      return LearningFreshness.translationChanged;
    }
    return LearningFreshness.current;
  }

  ValidatedLearningDocument validate(List<int> bytes, LearningSource source) {
    final json = decode(bytes);
    final qualityAware =
        _object(json['generation'])['engineVersion'] ==
        qualityAwareEngineVersion;
    final status = freshness(json, source);
    if (status != LearningFreshness.current) {
      _fail(status.name, 'document.source');
    }
    // Compare with canonical reconstruction, not AI-provided raw coordinates.
    if (!_equal(
          json['sentences'],
          source.sentences.map((s) => s.toJson()).toList(),
        ) ||
        _object(json['source'])['englishContentHash'] !=
            source.englishContentHash) {
      if (qualityAware) _fail('sentenceOrAnchorMismatch', 'document.sentences');
      final legacy = source.legacy;
      if (!_equal(
            json['sentences'],
            legacy.sentences.map((s) => s.toJson()).toList(),
          ) ||
          _object(json['source'])['englishContentHash'] !=
              legacy.englishContentHash) {
        _fail('sentenceOrAnchorMismatch', 'document.sentences');
      }
      source = legacy;
    }
    final document = ValidatedLearningDocument._(json, source);
    final seen = <String>{};
    var occurrenceCount = 0;
    final sentences = {for (final s in source.sentences) s.id: s};
    for (final item in document.items) {
      final id = item['itemId'] as String;
      if (id != learningItemId(item)) _fail('invalidItemId', 'document.items');
      if (!seen.add(id)) _fail('duplicateItemId', 'document.items');
      final occurrences = _array(item['occurrences']);
      occurrenceCount += occurrences.length;
      if (occurrenceCount > 5000) _fail('occurrenceLimit', 'document.items');
      final occurrenceKeys = <String>{};
      for (final raw in occurrences) {
        final o = _object(raw);
        final sentence = sentences[o['sentenceId']];
        if (sentence == null) {
          _fail('unknownSentence', 'document.items.occurrences');
        }
        if (qualityAware && !sentence.quality.allows(item['kind'] as String)) {
          _fail('ineligibleSourceOccurrence', 'document.items.occurrences');
        }
        final start = o['start'] as int, end = o['end'] as int;
        if (start >= end ||
            !isTextBoundary(sentence.text, start) ||
            !isTextBoundary(sentence.text, end)) {
          _fail('invalidOccurrenceRange', 'document.items.occurrences');
        }
        if (sentence.text.substring(start, end) != o['matchedText']) {
          _fail('occurrenceTextMismatch', 'document.items.occurrences');
        }
        try {
          sentence.resolve(source.cues, start, end);
        } on FormatException {
          _fail('unmappedOccurrence', 'document.items.occurrences');
        }
        if (!occurrenceKeys.add(learningHash([sentence.id, start, end]))) {
          _fail('duplicateOccurrence', 'document.items.occurrences');
        }
      }
    }
    return document;
  }
}
