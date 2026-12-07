import React, { useEffect, useRef, useState, useCallback } from 'react';
import { View, Text, TextInput, TouchableOpacity, StyleSheet, Alert, SafeAreaView, Platform, StatusBar, ActivityIndicator } from 'react-native';
import { WebView } from 'react-native-webview';
import AsyncStorage from '@react-native-async-storage/async-storage';
import NfcManager, { NfcTech, Ndef } from 'react-native-nfc-manager';

const clean = (u) => (u || '').trim().replace(/\/+$/, '');

export default function App() {
  const [ready, setReady] = useState(false);
  const [base, setBase] = useState('');
  const [key, setKey] = useState('');
  const [draftBase, setDraftBase] = useState('https://plantroom-tracker.onrender.com');
  const [draftKey, setDraftKey] = useState('');
  const [uri, setUri] = useState('');
  const [busy, setBusy] = useState(false);
  const web = useRef(null);
  const scanning = useRef(false);

  useEffect(() => {
    (async () => {
      try {
        const b = await AsyncStorage.getItem('base');
        const k = await AsyncStorage.getItem('key');
        if (b) { setBase(b); setKey(k || ''); setUri(b + '/?k=' + encodeURIComponent(k || '')); }
      } catch (e) {}
      try { await NfcManager.start(); } catch (e) {}
      setReady(true);
    })();
  }, []);

  const save = async () => {
    const b = clean(draftBase), k = draftKey.trim();
    if (!/^https:\/\//.test(b)) { Alert.alert('Address must start with https://'); return; }
    await AsyncStorage.setItem('base', b); await AsyncStorage.setItem('key', k);
    setBase(b); setKey(k); setUri(b + '/?k=' + encodeURIComponent(k));
  };

  const reset = async () => { await AsyncStorage.multiRemove(['base', 'key']); setBase(''); setUri(''); };

  const scan = useCallback(async () => {
    if (scanning.current || !base) return;
    scanning.current = true; setBusy(true);
    try {
      await NfcManager.requestTechnology(NfcTech.Ndef, { alertMessage: 'Hold the top of the phone to the tag' });
      const tag = await NfcManager.getTag();
      const recs = (tag && tag.ndefMessage) || [];
      let url = '';
      for (const r of recs) {
        if (Ndef.isType(r, Ndef.TNF_WELL_KNOWN, Ndef.RTD_URI)) { url = Ndef.uri.decodePayload(Uint8Array.from(r.payload)); break; }
      }
      if (!url) { Alert.alert('No link on this tag'); }
      else if (url.indexOf(base) !== 0) { Alert.alert('Not a tracker tag', url); }
      else { setUri(url); }
    } catch (e) {
      /* user cancelled the NFC sheet: nothing to do */
    } finally {
      try { await NfcManager.cancelTechnologyRequest(); } catch (e) {}
      scanning.current = false; setBusy(false);
    }
  }, [base]);

  // open the scanner straight away when the app starts, so scanning is: open app, hold tag
  useEffect(() => { if (ready && base) { const t = setTimeout(scan, 700); return () => clearTimeout(t); } }, [ready, base]);

  if (!ready) return <View style={s.c}><ActivityIndicator /></View>;

  if (!base) {
    return (
      <SafeAreaView style={s.setup}>
        <Text style={s.h}>Plantroom Scan</Text>
        <Text style={s.l}>Tracker address</Text>
        <TextInput style={s.i} value={draftBase} onChangeText={setDraftBase} autoCapitalize="none" autoCorrect={false} keyboardType="url" />
        <Text style={s.l}>Access key (if you use one)</Text>
        <TextInput style={s.i} value={draftKey} onChangeText={setDraftKey} autoCapitalize="none" autoCorrect={false} />
        <TouchableOpacity style={s.go} onPress={save}><Text style={s.gt}>Save</Text></TouchableOpacity>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={s.c}>
      <StatusBar barStyle="dark-content" />
      <WebView
        ref={web}
        source={{ uri }}
        style={{ flex: 1 }}
        originWhitelist={['https://*']}
        onShouldStartLoadWithRequest={(r) => r.url.indexOf(base) === 0 || r.url.indexOf('about:') === 0}
        setSupportMultipleWindows={false}
      />
      <View style={s.bar}>
        <TouchableOpacity style={s.b} onPress={() => setUri(base + '/?k=' + encodeURIComponent(key) + '&t=' + Date.now())}><Text style={s.bt}>Home</Text></TouchableOpacity>
        <TouchableOpacity style={[s.b, s.scan]} onPress={scan} disabled={busy}><Text style={[s.bt, { color: '#fff' }]}>{busy ? 'Scanning…' : 'Scan tag'}</Text></TouchableOpacity>
        <TouchableOpacity style={s.b} onPress={() => Alert.alert('Change tracker address or key?', '', [{ text: 'Cancel' }, { text: 'Change', onPress: reset }])}><Text style={s.bt}>Settings</Text></TouchableOpacity>
      </View>
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  c: { flex: 1, backgroundColor: '#fff', paddingTop: Platform.OS === 'android' ? StatusBar.currentHeight : 0 },
  setup: { flex: 1, padding: 24, backgroundColor: '#fff', justifyContent: 'center' },
  h: { fontSize: 26, fontWeight: '800', marginBottom: 24 },
  l: { fontSize: 13, color: '#475569', marginTop: 14, marginBottom: 4 },
  i: { borderWidth: 1, borderColor: '#475569', padding: 12, fontSize: 16 },
  go: { backgroundColor: '#2563eb', padding: 16, marginTop: 24, alignItems: 'center' },
  gt: { color: '#fff', fontWeight: '700', fontSize: 17 },
  bar: { flexDirection: 'row', borderTopWidth: 1, borderColor: '#94a3b8' },
  b: { flex: 1, padding: 16, alignItems: 'center', backgroundColor: '#f4f6f9' },
  scan: { backgroundColor: '#2563eb', flex: 1.4 },
  bt: { fontWeight: '700', fontSize: 16, color: '#0f172a' },
});
