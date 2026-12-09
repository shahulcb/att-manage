import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'package:flutter/material.dart';
import 'package:http/http.dart' as http;
import 'package:open_filex/open_filex.dart';
import 'package:package_info_plus/package_info_plus.dart';
import 'package:path_provider/path_provider.dart';
import 'api.dart';
import 'theme.dart';

class UpdateInfo {
  final String version, notes;
  final int? size;
  const UpdateInfo(this.version, this.notes, this.size);
}

/// In-app update: asks the server (no sign-in needed) for the newest release built by the GitHub Action, downloads the APK and opens
/// Android's installer. Android itself asks the user to confirm the install.
class Updater with WidgetsBindingObserver {
  Updater._();
  static final Updater i = Updater._();
  /// set while a newer version exists; the banner on every screen listens to it
  final ValueNotifier<UpdateInfo?> available = ValueNotifier(null);
  String current = '', build = '';
  // ignore: unused_field
  Timer? _timer;
  bool _dialogOpen = false;

  /// "1.0.4 (build 9)"
  String get label => current.isEmpty ? '' : '$current (build $build)';

  /// Call once at start: checks now, every 30 minutes, and whenever the app comes back to the foreground.
  Future<void> start() async {
    if (!Platform.isAndroid) return;
    final info = await PackageInfo.fromPlatform();
    current = info.version; build = info.buildNumber;
    WidgetsBinding.instance.addObserver(this);
    _timer = Timer.periodic(const Duration(minutes: 30), (_) => refresh());
    await refresh();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) { if (state == AppLifecycleState.resumed) refresh(); }

  static List<int> _v(String s) => s.split('.').map((x) => int.tryParse(x) ?? 0).toList();
  static bool _newer(String a, String b) {
    final x = _v(a), y = _v(b);
    for (var i = 0; i < 3; i++) {
      final p = i < x.length ? x[i] : 0, q = i < y.length ? y[i] : 0;
      if (p != q) return p > q;
    }
    return false;
  }

  /// Plain request: no token is sent, so it works signed out and never signs anybody out.
  /// Returns an error text, or null when the check itself worked.
  Future<String?> refresh() async {
    if (!Platform.isAndroid) return null;
    try {
      if (current.isEmpty) { final p = await PackageInfo.fromPlatform(); current = p.version; build = p.buildNumber; }
      final r = await http.get(Uri.parse('${Api.base0}/app/update')).timeout(const Duration(seconds: 15));
      if (r.statusCode != 200) return 'Could not check for updates right now.';
      final j = jsonDecode(r.body) as Map;
      final latest = j['version'] as String?;
      available.value = latest != null && _newer(latest, current) ? UpdateInfo(latest, '${j['notes'] ?? ''}', (j['size'] as num?)?.toInt()) : null;
      return null;
    } catch (_) {
      return 'Cannot reach the server. Check your internet connection.';
    }
  }

  /// Opens the update dialog for the newest version (does nothing if one is already open).
  Future<void> showDialogNow(BuildContext context) async {
    final u = available.value;
    if (u == null || _dialogOpen) return;
    _dialogOpen = true;
    try { await showDialog(context: context, barrierDismissible: false, builder: (_) => _UpdateDialog(version: u.version, notes: u.notes, size: u.size)); }
    finally { _dialogOpen = false; }
  }

  /// Button handler: checks now and tells the user what it found.
  Future<void> checkManually(BuildContext context) async {
    final m = ScaffoldMessenger.of(context);
    m.showSnackBar(const SnackBar(content: Text('Checking for updates…'), duration: Duration(seconds: 2)));
    final err = await refresh();
    if (!context.mounted) return;
    m.hideCurrentSnackBar();
    if (err != null) { m.showSnackBar(SnackBar(content: Text(err))); return; }
    if (available.value == null) { m.showSnackBar(SnackBar(content: Text('You have the latest version ($label).'))); return; }
    await showDialogNow(context);
  }
}

/// Bar shown at the top of EVERY screen while a newer version exists.
class UpdateBanner extends StatelessWidget {
  const UpdateBanner({super.key, required this.onTap});
  final VoidCallback onTap;
  @override
  Widget build(BuildContext context) => ValueListenableBuilder<UpdateInfo?>(
        valueListenable: Updater.i.available,
        builder: (context, u, _) => u == null ? const SizedBox.shrink() : Material(
          color: C.brand,
          child: InkWell(
            onTap: onTap,
            child: SafeArea(
              bottom: false,
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 9),
                child: Row(children: [
                  const Icon(Icons.system_update, color: Colors.white, size: 20), const SizedBox(width: 10),
                  Expanded(child: Text('Update available: ${u.version} (you have ${Updater.i.current})', maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(color: Colors.white, fontWeight: FontWeight.w700, fontSize: 13))),
                  const Text('UPDATE', style: TextStyle(color: C.accent, fontWeight: FontWeight.w800, fontSize: 13)),
                ]),
              ),
            ),
          ),
        ),
      );
}

/// "Version 1.0.4 · Check for updates" line for the sign-in screen (people can update before they can sign in).
class VersionLine extends StatelessWidget {
  const VersionLine({super.key});
  @override
  Widget build(BuildContext context) => FutureBuilder<PackageInfo>(
        future: PackageInfo.fromPlatform(),
        builder: (context, snap) => Column(mainAxisSize: MainAxisSize.min, children: [
          Text('Version ${snap.data == null ? '' : '${snap.data!.version} (build ${snap.data!.buildNumber})'}', style: const TextStyle(color: C.muted, fontSize: 12)),
          TextButton.icon(
            onPressed: () => Updater.i.checkManually(context),
            icon: const Icon(Icons.system_update, size: 16), label: const Text('Check for updates'),
            style: TextButton.styleFrom(visualDensity: VisualDensity.compact, textStyle: const TextStyle(fontSize: 12, fontWeight: FontWeight.w700)),
          ),
        ]),
      );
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
