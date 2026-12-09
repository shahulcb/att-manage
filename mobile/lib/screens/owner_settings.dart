import 'package:flutter/material.dart';
import '../api.dart';
import '../punch_service.dart';
import '../theme.dart';
import '../updater.dart';
import '../widgets/ui.dart';

class OwnerSettings extends StatefulWidget {
  const OwnerSettings({super.key});
  @override
  State<OwnerSettings> createState() => _OwnerSettingsState();
}

class _OwnerSettingsState extends State<OwnerSettings> {
  Map? s;
  String? error;
  bool saving = false;
  final c = <String, TextEditingController>{};
  Set<int> days = {};
  bool quotaOn = false;

  static const keys = ['orgName', 'officeLat', 'officeLng', 'radiusM', 'workStart', 'workEnd', 'graceMinutes', 'timezone', 'maxAccuracyM', 'lunchStart', 'lunchEnd', 'lunchMinutes', 'holidays', 'faceThreshold', 'faceMargin', 'livenessActions', 'leaveQuotaCasual', 'leaveQuotaSick', 'leaveQuotaOther', 'leaveYearStartMonth'];

  @override
  void initState() { super.initState(); load(); }

  Future<void> load() async {
    try {
      s = await Api.i.get('/owner/settings');
      for (final k in keys) { c.putIfAbsent(k, TextEditingController.new).text = s![k] == null ? '' : '${s![k]}'; }
      days = (s!['workDays'] as String).split(',').map(int.parse).toSet();
      quotaOn = s!['leaveQuotaEnabled'] == true;
      error = null;
    } catch (e) { error = '$e'; }
    if (mounted) setState(() {});
  }

  Future<void> useMyLocation() async {
    try {
      final p = await PunchService.currentLocation();
      if (p.isMocked) throw ApiError(0, 'MOCK', 'Mock location is on. Turn it off.');
      c['officeLat']!.text = p.latitude.toStringAsFixed(6);
      c['officeLng']!.text = p.longitude.toStringAsFixed(6);
      setState(() {});
      if (mounted) toast(context, 'Location captured (±${p.accuracy.round()} m). Stand at the office entrance for best accuracy, then Save.');
    } catch (e) { if (mounted) toast(context, '$e', error: true); }
  }

  Future<void> save() async {
    double? d(String k) => c[k]!.text.trim().isEmpty ? null : double.tryParse(c[k]!.text.trim());
    int? n(String k) => int.tryParse(c[k]!.text.trim());
    final lat = d('officeLat'), lng = d('officeLng');
    if ((lat == null) != (lng == null) || (c['officeLat']!.text.trim().isNotEmpty && lat == null) || (c['officeLng']!.text.trim().isNotEmpty && lng == null)) return toast(context, 'Enter valid latitude and longitude', error: true);
    if (n('radiusM') == null || n('graceMinutes') == null || n('maxAccuracyM') == null) return toast(context, 'Radius, grace and accuracy must be whole numbers', error: true);
    if (days.isEmpty) return toast(context, 'Select at least one working day', error: true);
    setState(() => saving = true);
    try {
      s = await Api.i.put('/owner/settings', {
        'orgName': c['orgName']!.text.trim(), 'officeLat': lat, 'officeLng': lng, 'radiusM': n('radiusM'),
        'workStart': c['workStart']!.text.trim(), 'workEnd': c['workEnd']!.text.trim(), 'graceMinutes': n('graceMinutes'),
        'lunchStart': c['lunchStart']!.text.trim(), 'lunchEnd': c['lunchEnd']!.text.trim(), 'lunchMinutes': int.tryParse(c['lunchMinutes']!.text.trim()) ?? 60,
        'holidays': c['holidays']!.text.replaceAll(' ', ''), 'faceThreshold': double.tryParse(c['faceThreshold']!.text.trim()) ?? 0.65, 'faceMargin': double.tryParse(c['faceMargin']!.text.trim()) ?? 0.05, 'livenessActions': (int.tryParse(c['livenessActions']!.text.trim()) ?? 1).clamp(1, 2), 'leaveQuotaEnabled': quotaOn,
        'leaveQuotaCasual': double.tryParse(c['leaveQuotaCasual']!.text.trim()) ?? 0, 'leaveQuotaSick': double.tryParse(c['leaveQuotaSick']!.text.trim()) ?? 0,
        'leaveQuotaOther': double.tryParse(c['leaveQuotaOther']!.text.trim()) ?? 0, 'leaveYearStartMonth': int.tryParse(c['leaveYearStartMonth']!.text.trim()) ?? 1, 'workDays': (days.toList()..sort()).join(','), 'timezone': c['timezone']!.text.trim(), 'maxAccuracyM': n('maxAccuracyM'),
      });
      if (mounted) toast(context, 'Settings saved');
    } catch (e) { if (mounted) toast(context, '$e', error: true); }
    finally { if (mounted) setState(() => saving = false); }
  }

  Widget _t(String k, String label, {TextInputType? type, int lines = 1, bool obscure = false}) => Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: TextField(controller: c[k], keyboardType: type, maxLines: lines, obscureText: obscure, decoration: InputDecoration(labelText: label)));

  Widget _h(String t) => SectionTitle(t);

  @override
  Widget build(BuildContext context) {
    if (s == null) {
      return TabPage(onRefresh: load, children: [error != null ? StateView(icon: Icons.cloud_off_rounded, title: 'Could not load settings', message: error, actionLabel: 'Try again', onAction: load) : const SkeletonList(count: 5)]);
    }
    const dn = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    return TabPage(onRefresh: load, children: [
      const ScreenHeader('Settings', subtitle: 'Hours, location and rules'),
      _h('Organisation'),
      _t('orgName', 'Organisation name'),
      _h('Punch location'),
      InfoCard(color: C.accent, child: const Text('One common office location for everyone. Employees can punch only inside this radius.')),
      Row(children: [Expanded(child: _t('officeLat', 'Latitude', type: const TextInputType.numberWithOptions(decimal: true, signed: true))), const SizedBox(width: 10), Expanded(child: _t('officeLng', 'Longitude', type: const TextInputType.numberWithOptions(decimal: true, signed: true)))]),
      OutlinedButton.icon(onPressed: useMyLocation, icon: const Icon(Icons.my_location), label: const Text('Use my current location')),
      const SizedBox(height: 12),
      Row(children: [Expanded(child: _t('radiusM', 'Radius (meters)', type: TextInputType.number)), const SizedBox(width: 10), Expanded(child: _t('maxAccuracyM', 'Max GPS error (m)', type: TextInputType.number))]),
      _h('Work hours'),
      Row(children: [Expanded(child: _t('workStart', 'Start (HH:MM)')), const SizedBox(width: 10), Expanded(child: _t('workEnd', 'End (HH:MM)'))]),
      _t('graceMinutes', 'Late grace (minutes)', type: TextInputType.number),
      _t('timezone', 'Timezone (e.g. Asia/Kolkata)'),
      Wrap(spacing: 8, runSpacing: 8, children: [for (var i = 0; i < 7; i++) Pill(dn[i], selected: days.contains(i), onTap: () => setState(() => days.contains(i) ? days.remove(i) : days.add(i)))]),
      _h('Lunch break'),
      Row(children: [Expanded(child: _t('lunchStart', 'Can start from (HH:MM)')), const SizedBox(width: 10), Expanded(child: _t('lunchEnd', 'Must start by (HH:MM)'))]),
      _t('lunchMinutes', 'Allowed length (minutes)', type: TextInputType.number),
      _h('Face matching'),
      Row(children: [
        Expanded(child: _t('faceThreshold', 'Match strictness (0.40–0.90)', type: const TextInputType.numberWithOptions(decimal: true))), const SizedBox(width: 10),
        Expanded(child: _t('faceMargin', 'Look-alike margin (0–0.20)', type: const TextInputType.numberWithOptions(decimal: true))),
      ]),
      _t('livenessActions', 'Random actions per punch: 1 (faster) or 2 (stricter)', type: TextInputType.number),
      const Text('Higher strictness = fewer wrong people accepted, but more genuine retries. Start at 0.65 and use Employees → Face checks to see real scores before changing it.', style: TextStyle(color: Colors.black54, fontSize: 12)),
      _h('Leave quota'),
      SwitchListTile(contentPadding: EdgeInsets.zero, title: const Text('Limit leave with a yearly quota'), subtitle: Text(quotaOn ? 'Requests over the balance are blocked' : 'Off: employees can take any amount of leave'), value: quotaOn, onChanged: (v) => setState(() => quotaOn = v)),
      if (quotaOn) ...[
        const SizedBox(height: 8),
        Row(children: [
          Expanded(child: _t('leaveQuotaCasual', 'Casual (days)', type: const TextInputType.numberWithOptions(decimal: true))), const SizedBox(width: 10),
          Expanded(child: _t('leaveQuotaSick', 'Sick (days)', type: const TextInputType.numberWithOptions(decimal: true))), const SizedBox(width: 10),
          Expanded(child: _t('leaveQuotaOther', 'Other (days)', type: const TextInputType.numberWithOptions(decimal: true))),
        ]),
        const Text('0 means that type is not allowed. Half days count as 0.5.', style: TextStyle(color: Colors.black54, fontSize: 12)),
        const SizedBox(height: 12),
        _t('leaveYearStartMonth', 'Leave year starts in month (1 = Jan … 12 = Dec)', type: TextInputType.number),
      ],
      _h('Holidays'),
      _t('holidays', 'Holiday dates (YYYY-MM-DD, comma separated)', lines: 2),
      _h('ERP attendance copy'),
      const ErpSyncCard(),
      const SizedBox(height: 20),
      ActionButton(label: 'Save settings', icon: Icons.check_rounded, onPressed: save, loading: saving, dark: true),
      const SizedBox(height: 14),
      Center(child: Text('App version ${Updater.i.label}', style: const TextStyle(color: C.muted, fontSize: 12))),
    ]);
  }
}

/// Shows the copy of finished days into the ERP's attendance table, and a "Sync now" button.
class ErpSyncCard extends StatefulWidget {
  const ErpSyncCard({super.key});
  @override
  State<ErpSyncCard> createState() => _ErpSyncCardState();
}

class _ErpSyncCardState extends State<ErpSyncCard> {
  Map? st;
  String? error;
  bool running = false;

  @override
  void initState() { super.initState(); load(); }

  Future<void> load() async {
    try { st = await Api.i.get('/owner/erp-sync'); error = null; } on ApiError catch (e) { error = e.message; } catch (e) { error = '$e'; }
    if (mounted) setState(() {});
  }

  Future<void> run() async {
    setState(() => running = true);
    try {
      final r = await Api.i.post('/owner/erp-sync/run') as Map;
      if (!mounted) return;
      if (r['error'] != null) { toast(context, '${r['error']}', error: true); }
      else { toast(context, r['sent'] == 0 && r['failed'] == 0 ? 'Nothing new to send' : 'Sent ${r['sent']} day(s)${r['failed'] > 0 ? ', ${r['failed']} failed' : ''}'); }
      await load();
    } on ApiError catch (e) { if (mounted) toast(context, e.message, error: true); }
    catch (e) { if (mounted) toast(context, '$e', error: true); }
    if (mounted) setState(() => running = false);
  }

  String _when(String? iso) => iso == null ? 'never' : DateTime.parse(iso).toLocal().toString().substring(0, 16);

  @override
  Widget build(BuildContext context) {
    final enabled = st?['enabled'] == true;
    final last = st?['lastRun'] as Map?;
    final failed = (st?['failedRows'] as List?) ?? const [];
    return Container(
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(color: Colors.white, borderRadius: BorderRadius.circular(22), boxShadow: [BoxShadow(color: C.ink.withValues(alpha: 0.05), blurRadius: 14, offset: const Offset(0, 5))]),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        if (error != null) Text(error!, style: const TextStyle(color: C.danger))
        else if (st == null) const Text('Loading…', style: TextStyle(color: C.muted))
        else ...[
          Text(enabled ? 'On: finished days go to the ERP every night at 00:10.' : 'Off: the server has no ERP database configured.', style: const TextStyle(fontWeight: FontWeight.w700)),
          const SizedBox(height: 6),
          Text(last == null ? 'Not run since the server started.' : 'Last run ${_when(last['at'])}: sent ${last['sent']}, failed ${last['failed']}${last['closedThrough'] != null ? ', days up to ${last['closedThrough']}' : ''}', style: const TextStyle(color: C.muted, fontSize: 12)),
          if (last?['error'] != null) Padding(padding: const EdgeInsets.only(top: 6), child: Text('${last!['error']}', style: const TextStyle(color: C.danger, fontSize: 12))),
          if (failed.isNotEmpty) ...[
            const SizedBox(height: 10),
            const Text('Rows that could not be sent', style: TextStyle(fontWeight: FontWeight.w800, fontSize: 13)),
            for (final f in failed.take(5)) Padding(padding: const EdgeInsets.only(top: 4), child: Text('${f['date']} · ${f['employee']?['name'] ?? ''}: ${f['erpSyncError'] ?? 'error'}', style: const TextStyle(color: C.muted, fontSize: 12))),
            if (failed.length > 5) Text('and ${failed.length - 5} more', style: const TextStyle(color: C.muted, fontSize: 12)),
          ],
        ],
        const SizedBox(height: 14),
        ActionButton(label: 'Sync now', icon: Icons.sync_rounded, onPressed: enabled ? run : null, loading: running),
      ]),
    );
  }
}
