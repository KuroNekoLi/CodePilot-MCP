import 'dart:convert';
import 'dart:io';

import 'engine.dart';

Future<void> main() async {
  final input = await stdin.transform(utf8.decoder).join();
  stdout.write(runKitJson(input));
}
