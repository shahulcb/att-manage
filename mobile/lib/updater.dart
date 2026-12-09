import 'dart:io';
import 'package:flutter/material.dart';
import 'package:http/http.dart' as http;
import 'package:open_filex/open_filex.dart';
import 'package:package_info_plus/package_info_plus.dart';
import 'package:path_provider/path_provider.dart';
import 'api.dart';
import 'theme.dart';

/// In-app update: asks the server for the newest release (built by the GitHub Action), downloads the APK and opens
/// Android's installer. Android itself asks the user to confirm the install.
class Updater {
  static bool _checked = false;

  static List<int> _v(String s) => s.split('.').map((x) => int.tryParse(x) ?? 0).toList();
  static bool _newer(String a, String b) {
    final x = _v(a), y = _v(b);
    for (var i = 0; i < 3; i++) {
      final p = i < x.length ? x[i] : 0, q = i < y.length ? y[i] : 0;
      if (p != q) return p > q;
    }
    return false;
  }

  static void checkOnStart(GlobalKey<NavigatorState> key) {
    final c = key.currentContext;
    if (c != null) check(c);
  }

  /// Quiet check on app start; shows the dialog only when a newer version exists. [manual] also reports "up to date".
  static Future<void> check(BuildContext context, {bool manual = false}) async {
    if (!Platform.isAndroid || (_checked && !manual)) return;
    _checked = true;
    try {
      final info = await Api.i.get('/app/update') as Map;
      final latest = info['version'] as String?;
      final current = (await PackageInfo.fromPlatform()).version;
      if (!context.mounted) return;
      if (latest != null && _newer(latest, current)) {
        await showDialog(context: context, barrierDismissible: false, builder: (_) => _UpdateDialog(version: latest, notes: '${info['notes'] ?? ''}', size: (info['size'] as num?)?.toInt()));
      } else if (manual) {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('You have the latest version ($current).')));
      }
    } catch (e) {
      if (manual && context.mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('$e')));
    }
  }
}

class _UpdateDialog extends StatefulWidget {
  const _UpdateDialog({required this.version, required this.notes, this.size});
  final String version, notes;
  final int? size;
  @override
  State<_UpdateDialog> createState() => _UpdateDialogState();
}

class _UpdateDialogState extends State<_UpdateDialog> {
  double? _progress;
  bool _busy = false;
  String? _error;

  Future<void> _download() async {
    setState(() { _busy = true; _error = null; _progress = 0; });
    try {
      final dir = await getTemporaryDirectory();
      final file = File('${dir.path}/attendance-update.apk');
      final client = http.Client();
      try {
        final res = await client.send(http.Request('GET', Uri.parse('${Api.i.base}/app/update/apk'))).timeout(const Duration(seconds: 30));
        if (res.statusCode != 200) throw 'The server could not provide the update (${res.statusCode}). Try again later.';
        final total = res.contentLength ?? widget.size ?? 0;
        var got = 0;
        final sink = file.openWrite();
        try {
          await for (final chunk in res.stream) {
            sink.add(chunk);
            got += chunk.length;
            if (total > 0 && mounted) setState(() => _progress = got / total);
          }
        } finally { await sink.close(); }
        if (total > 0 && got < total) throw 'Download was interrupted. Please try again.';
      } finally { client.close(); }
      final r = await OpenFilex.open(file.path, type: 'application/vnd.android.package-archive');
      if (r.type != ResultType.done) throw 'Could not open the installer: ${r.message}';
      if (mounted) Navigator.pop(context);
    } catch (e) {
      if (mounted) setState(() { _busy = false; _progress = null; _error = e is String ? e : 'Download failed. Check your connection and try again.'; });
    }
  }

  @override
  Widget build(BuildContext context) {
    final mb = widget.size == null ? '' : ' (${(widget.size! / 1048576).toStringAsFixed(0)} MB)';
    return AlertDialog(
      title: const Text('Update available'),
      content: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
        Text('Version ${widget.version}$mb is ready.'),
        if (widget.notes.trim().isNotEmpty) Padding(padding: const EdgeInsets.only(top: 8), child: Text(widget.notes.trim(), maxLines: 6, overflow: TextOverflow.ellipsis)),
        if (_busy) Padding(padding: const EdgeInsets.only(top: 16), child: LinearProgressIndicator(value: _progress, color: C.accentDeep)),
        if (_error != null) Padding(padding: const EdgeInsets.only(top: 12), child: Text(_error!, style: const TextStyle(color: Colors.red))),
      ]),
      actions: [
        TextButton(onPressed: _busy ? null : () => Navigator.pop(context), child: const Text('Later')),
        FilledButton(onPressed: _busy ? null : _download, child: Text(_error == null ? 'Update' : 'Retry')),
      ],
    );
  }
}
