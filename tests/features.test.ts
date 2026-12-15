// Tests des fonctions « agenda » et « vocabulaire ».
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseIcs } from '../src/main/calendar';
import { planMerge, planSplit } from '../src/main/merge';
import { isLocalUrl, participantNotice } from '../src/main/privacy';
import { sanitize } from '../src/main/diag';
import { homedir } from 'node:os';
import { retrieve } from '../src/main/retrieval';
import { Voices, type VoiceStore } from '../src/main/voices';
import { packWavs, splitPacked } from '../src/main/pack';
import { Budget, PROBE_EVERY, parseGroqDuration, sttEndpoint } from '../src/main/groq';
import { planLongSummary } from '../src/main/ai';
import { planReassign } from '../src/main/reassign';
import { pcm16ToWav } from '../src/main/wav';
import { toTurns, voiceLabel } from '../src/shared/transcript';
import { applyCorrections, learnFromEdit, mentions, suggestTerms } from '../src/main/vocabulary';
import { migrateShortcuts } from '../src/main/settings';
import { sttMissing, sttModeOf } from '../src/shared/stt';
import type { MeetingMeta, Segment, Voice } from '../src/shared/types';
import { meetingToMarkdown } from '../src/main/exporter';
import { parseBundle, parseDurationLabel, parseMinuteMarkdown, toBundle } from '../src/main/transfer';

const ics = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Google Inc//Google Calendar 70.9054//EN
BEGIN:VTIMEZONE
TZID:Europe/Rome
BEGIN:STANDARD
DTSTART:19701025T030000
RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU
TZOFFSETFROM:+0200
TZOFFSETTO:+0100
END:STANDARD
BEGIN:DAYLIGHT
DTSTART:19700329T020000
RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU
TZOFFSETFROM:+0100
TZOFFSETTO:+0200
END:DAYLIGHT
END:VTIMEZONE
BEGIN:VEVENT
UID:weekly-1@google.com
DTSTART;TZID=Europe/Rome:20260907T100000
DTEND;TZID=Europe/Rome:20260907T110000
RRULE:FREQ=WEEKLY;BYDAY=MO
EXDATE;TZID=Europe/Rome:20260921T100000
SUMMARY:Point hebdo marketing
ORGANIZER;CN=Adrien Robino:mailto:adrien@example.org
ATTENDEE;CN=Giulia Rossi;PARTSTAT=ACCEPTED:mailto:giulia@example.org
ATTENDEE;CN=Salle Milano:mailto:c_188@resource.calendar.google.com
DESCRIPTION:Rejoindre : https://meet.google.com/abc-defg-hij
END:VEVENT
BEGIN:VEVENT
UID:weekly-1@google.com
RECURRENCE-ID;TZID=Europe/Rome:20260928T100000
DTSTART;TZID=Europe/Rome:20260928T143000
DTEND;TZID=Europe/Rome:20260928T153000
SUMMARY:Point hebdo marketing (déplacé)
END:VEVENT
BEGIN:VEVENT
UID:allday@google.com
DTSTART;VALUE=DATE:20260928
DTEND;VALUE=DATE:20260929
SUMMARY:Congés
END:VEVENT
BEGIN:VEVENT
UID:cancel@google.com
DTSTART:20260929T080000Z
DTEND:20260929T090000Z
STATUS:CANCELLED
SUMMARY:Annulé
END:VEVENT
END:VCALENDAR`;

test('agenda : récurrence hebdomadaire, fuseau, exception déplacée, annulation, journée entière', () => {
  const now = Date.UTC(2026, 8, 24, 12, 0); // jeudi 24 septembre 2026
  const evs = parseIcs(ics, 'Google', now);
  const inWindow = evs.filter((e) => e.end > now - 12 * 3600_000);
  // prochaine occurrence : lundi 28/09, déplacée à 14h30 (Rome, UTC+2) = 12h30 UTC
  const moved = inWindow.find((e) => e.title.includes('déplacé'));
  assert.ok(moved, 'occurrence déplacée présente');
  assert.equal(new Date(moved!.start).toISOString(), '2026-09-28T12:30:00.000Z');
  assert.ok(!evs.some((e) => e.title === 'Congés'), 'journée entière ignorée');
  assert.ok(!evs.some((e) => e.title === 'Annulé'), 'annulation ignorée');
  // participants : personnes seulement (pas la salle), organisateur inclus
  const early = parseIcs(ics, 'Google', Date.UTC(2026, 8, 10, 12, 0));
  const weekly = early.find((e) => e.title === 'Point hebdo marketing');
  assert.equal(new Date(weekly!.start).toISOString(), '2026-09-14T08:00:00.000Z', 'lundi 10 h à Rome = 8 h UTC');
  assert.deepEqual(weekly?.attendees.sort(), ['Adrien Robino', 'Giulia Rossi']);
  assert.equal(weekly?.link, 'https://meet.google.com/abc-defg-hij');
  // l'occurrence exclue (21/09) n'apparaît pas
  const around = parseIcs(ics, 'Google', Date.UTC(2026, 8, 18, 12, 0));
  assert.ok(!around.some((e) => new Date(e.start).toISOString().startsWith('2026-09-21')));
});

test('vocabulaire : une correction de nom propre est apprise et réappliquée', () => {
  const learned = learnFromEdit('On a lancé la campagne delphe hier avec campus france.', 'On a lancé la campagne DELF hier avec Campus France.');
  assert.deepEqual(
    learned.map((l) => [l.from, l.to]),
    [
      ['delphe', 'DELF'],
      ['campus france', 'Campus France'],
    ],
  );
  assert.equal(applyCorrections('Les inscriptions au Delphe sont ouvertes.', learned), 'Les inscriptions au DELF sont ouvertes.');
});

test('vocabulaire : une correction de grammaire n’est pas apprise', () => {
  assert.deepEqual(learnFromEdit('Il et parti à midi.', 'Il est parti à midi.'), []);
});

test('vocabulaire : suggestions de noms propres et sigles récurrents', () => {
  const meta = (id: string) => ({ id }) as MeetingMeta;
  const seg = (text: string) => ({ id: 'x', ch: 'them' as const, t0: 0, t1: 1, text });
  const sugg = suggestTerms(
    [
      { meta: meta('a'), segments: [seg('On parle du DALF avec Giulia et du DALF encore.'), seg('Et le DALF.')] },
      { meta: meta('b'), segments: [seg('Le DALF revient, Giulia confirme.')] },
    ],
    'DELF',
    [],
  );
  assert.ok(sugg.some((s) => s.term === 'DALF'));
});

test('alerte prénom : détecte « Adrien » sans tenir compte des accents ni de la casse', () => {
  assert.equal(mentions('adrien, tu peux valider les visuels ?', 'Adrien Robino'), true);
  assert.equal(mentions('On en reparle demain.', 'Adrien'), false);
  assert.equal(mentions('Moi je pense que…', 'Moi'), false);
});

test('alerte prénom : un prénom qui est aussi un mot courant (« Will ») ne sonne que si on s’adresse à la personne', () => {
  const ordinary = [
    'I will send the deck tomorrow.',
    'Will you share your screen?',
    'We will see next week, will we?',
    'That will be all for today.',
    'Will it be ready by Friday?',
    'Will do.',
    'I think it will work. Will see.',
  ];
  const addressed = [
    'Will, can you share your screen?',
    'Thanks, Will.',
    'What do you think, Will?',
    'Over to you Will.',
    'I’ll ask Will to send it.',
    'OK. Will?',
  ];
  const falseAlerts = ordinary.filter((s) => mentions(s, 'Will'));
  const missed = addressed.filter((s) => !mentions(s, 'Will Turner'));
  assert.deepEqual(falseAlerts, []);
  assert.deepEqual(missed, []);
  // français et italien
  assert.equal(mentions('C’est solide comme la pierre.', 'Pierre'), false);
  assert.equal(mentions('Pierre, tu peux partager ton écran ?', 'Pierre'), true);
  assert.equal(mentions('La parete è bianca, sarà pronta domani.', 'Bianca'), false);
  assert.equal(mentions('Sarà pronto domani.', 'Sara'), false);
  assert.equal(mentions('Bianca, ci sei?', 'Bianca'), true);
  assert.equal(mentions('On pousse au max.', 'Max'), false);
  assert.equal(mentions('Merci Max !', 'Max'), true);
});

test('raccourcis Mac : les anciens ⌃⌥⌘ par défaut deviennent ⌃⌥, les personnalisés restent', () => {
  const saved = { toggleRecord: 'Control+Alt+Command+R', copy: 'Command+Shift+C', mini: 'Control+Alt+Command+T' };
  const out = migrateShortcuts(saved);
  if (process.platform === 'darwin') {
    assert.deepEqual(out, { toggleRecord: 'Control+Alt+R', copy: 'Command+Shift+C', mini: 'Control+Alt+T' });
  } else {
    assert.deepEqual(out, saved);
  }
  assert.equal(saved.toggleRecord, 'Control+Alt+Command+R'); // l'original n'est pas modifié
});

test('raccourcis Mac : pas de migration si les nouvelles touches sont déjà prises par une autre action', () => {
  const saved = { toggleRecord: 'Control+Alt+Command+R', bookmark: 'Control+Alt+R' }; // ⌃⌥R déjà pris par le signet
  assert.deepEqual(migrateShortcuts(saved), saved);
  // ⌃⌥M est le défaut du signet
  const swapped = { toggleRecord: 'Control+Alt+Command+M' };
  assert.deepEqual(migrateShortcuts(swapped), swapped);
});

test('question sur une longue réunion : retrouve les bons passages, même écrits autrement', () => {
  const meta = { speakers: { me: 'Moi', them: 'Eux' } } as MeetingMeta;
  const filler = 'On fait le point sur le planning de la rentrée et les salles disponibles pour les ateliers.';
  const segments = Array.from({ length: 120 }, (_, i) => ({
    id: `s${i}`,
    ch: (i % 2 ? 'me' : 'them') as 'me' | 'them',
    t0: i * 120_000,
    t1: i * 120_000 + 8_000,
    text: filler,
  }));
  segments[40].text = 'Pour Studio Nova, c’est Camille qui reprend l’activation des comptes.';
  segments[90].text = 'Le budget des inscriptions baisse de 12 % par rapport à l’an dernier.';
  // mot collé dans la question, séparé dans la transcription
  const a = retrieve(meta, segments, 'on parle de studionova ou pas ?', 2_000);
  assert.ok(a && a.text.includes('Studio Nova') && a.text.includes('[1:20:00]'));
  assert.ok(!a.text.includes('Le budget'));
  // flexion : « inscrit » ≈ « inscriptions » ne compte pas, « inscription » oui
  const b = retrieve(meta, segments, 'qu’a-t-on dit sur l’inscription ?', 2_000);
  assert.ok(b && b.text.includes('12 %'));
  // faute de frappe sur un nom propre
  const c = retrieve(meta, segments, 'que fait Camillle ?', 2_000);
  assert.ok(c && c.text.includes('Camille'));
  // rien à voir avec la réunion
  assert.equal(retrieve(meta, segments, 'et la météo à Tokyo ?', 2_000), null);
  // budget respecté
  assert.ok(retrieve(meta, segments, 'planning des salles', 1_000)!.text.length <= 1_000);
});

test('voix : trois intervenants qui alternent sont séparés, nommés et gardés en fin de réunion', () => {
  // empreintes simulées : une direction par personne, plus du bruit (comme d'une phrase à l'autre)
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  const base = [0, 1, 2].map(() => Array.from({ length: 64 }, rnd));
  const print = (who: number, noise = 0.55) => base[who].map((x) => x + noise * rnd());
  const meta = { id: 'm', speakers: { me: 'Adrien', them: 'Eux' }, voices: {} as Record<string, Voice> } as MeetingMeta;
  const segs: Segment[] = [];
  const io: VoiceStore = {
    dir: () => null,
    meta: () => meta,
    segments: () => segs,
    setVoices: (_id, v) => (meta.voices = v),
    putSegment: (_id, seg) => {
      const i = segs.findIndex((x) => x.id === seg.id);
      if (i >= 0) segs[i] = seg;
    },
  };
  const v = new Voices(io);
  const truth = [0, 1, 0, 2, 1, 1, 0, 2, 2, 0, 1, 2, 0, 1];
  truth.forEach((who, i) => {
    const seg: Segment = { id: `s${i}`, ch: 'them', t0: i * 10_000, t1: i * 10_000 + 4_000, text: `phrase ${i}` };
    seg.spk = v.assign('m', seg, print(who));
    segs.push(seg);
  });
  // même personne ⇔ même intervenant
  for (let i = 0; i < truth.length; i++)
    for (let j = 0; j < truth.length; j++) assert.equal(segs[i].spk === segs[j].spk, truth[i] === truth[j], `${i}/${j}`);
  assert.equal(Object.keys(meta.voices!).length, 3);
  assert.equal(voiceLabel(meta, 'them', segs[0].spk), 'Participant A');
  // un nom donné s'applique à toute la réunion, et les tours changent à chaque changement de voix
  meta.voices![segs[1].spk!].name = 'Camille';
  assert.equal(voiceLabel(meta, 'them', segs[4].spk), 'Camille');
  assert.equal(toTurns(segs).length, 12);
  // extrait trop court pour une empreinte, juste après : même personne qui continue
  const short: Segment = { id: 'x', ch: 'them', t0: 134_500, t1: 135_200, text: 'oui' };
  assert.equal(v.assign('m', short, undefined), segs[13].spk);
  // fin de réunion : rien ne bouge, le nom est conservé
  v.refine('m');
  assert.equal(Object.values(meta.voices!).filter((x) => x.name === 'Camille').length, 1);
  assert.equal(new Set(segs.map((s) => s.spk)).size, 3);
});

test('voix : une même personne découpée en deux groupes est réunie en fin de réunion', () => {
  let seed = 11;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  const a = Array.from({ length: 64 }, rnd);
  const meta = { id: 'm', speakers: { me: 'Moi', them: 'Eux' }, voices: {} as Record<string, Voice> } as MeetingMeta;
  const segs: Segment[] = [];
  const v = new Voices({
    dir: () => null,
    meta: () => meta,
    segments: () => segs,
    setVoices: (_id, x) => (meta.voices = x),
    putSegment: (_id, seg) => {
      const i = segs.findIndex((x) => x.id === seg.id);
      if (i >= 0) segs[i] = seg;
    },
  });
  // la voix « dérive » (autre micro, autre pièce) : au début, deux groupes se forment
  for (let i = 0; i < 12; i++) {
    const drift = i < 6 ? 0 : 0.9;
    const e = a.map((x, k) => x + drift * Math.sin(k) + 0.25 * rnd());
    const seg: Segment = { id: `s${i}`, ch: 'them', t0: i * 10_000, t1: i * 10_000 + 5_000, text: 't' };
    seg.spk = v.assign('m', seg, e);
    segs.push(seg);
  }
  v.refine('m');
  assert.equal(new Set(segs.map((s) => s.spk)).size, 1);
  assert.equal(Object.keys(meta.voices!).length, 1);
  assert.equal(voiceLabel(meta, 'them', segs[0].spk), 'Participant A');
});

test('fusion : un enregistrement coupé puis relancé redevient une seule réunion', () => {
  const base = { speakers: { me: 'Moi', them: 'Participants' }, bookmarks: [], notes: '', hasAudio: true } as unknown as MeetingMeta;
  const a = { ...base, id: 'a', title: 'Point DELF', startedAt: 1_000_000, durationMs: 60_000, notes: 'relancer Camille',
    voices: { them1: { n: 1, name: 'Camille' }, me1: { n: 0, owner: true } } } as MeetingMeta;
  const b = { ...base, id: 'b', title: 'Réunion', startedAt: 1_000_000 + 90_000, durationMs: 30_000,
    bookmarks: [{ id: 'x', t: 5_000, label: 'budget' }],
    voices: { them1: { n: 1 }, me1: { n: 0, owner: true } } } as MeetingMeta;
  const seg = (id: string, t0: number, spk?: string): Segment => ({ id, ch: spk?.startsWith('me') ? 'me' : 'them', t0, t1: t0 + 3000, text: id, spk });
  const plan = planMerge(a, [seg('a1', 0, 'them1'), seg('a2', 10_000, 'me1')], b, [seg('b1', 2_000, 'them1'), seg('b2', 8_000, 'me1')]);
  // la suite est placée 90 s plus loin, dans l'ordre
  assert.deepEqual(plan.segments.map((s) => [s.id, s.t0]), [['a1', 0], ['a2', 10_000], ['b1', 92_000], ['b2', 98_000]]);
  // la voix « them1 » de b n'est pas Camille : elle devient une nouvelle lettre ; l'utilisateur reste une seule voix
  assert.equal(plan.segments[2].spk, 'them2');
  assert.equal(plan.segments[3].spk, 'me1');
  assert.equal(plan.patch.voices!.them2.n, 2);
  assert.equal(plan.patch.durationMs, 120_000);
  assert.equal(plan.patch.bookmarks![0].t, 95_000);
  assert.equal(plan.patch.notes, 'relancer Camille');
  assert.ok('summary' in plan.patch && plan.patch.summary === undefined);
});

test('séparation : la phrase choisie ouvre une nouvelle réunion, horodatée depuis zéro', () => {
  const meta = { id: 'm', title: 'Comité', startedAt: 5_000_000, durationMs: 100_000, notes: 'n', hasAudio: true,
    speakers: { me: 'Moi', them: 'Participants' },
    bookmarks: [{ id: 'k1', t: 10_000, label: 'a' }, { id: 'k2', t: 70_000, label: 'b' }],
    voices: { them1: { n: 1, name: 'Camille' }, them2: { n: 2 } } } as unknown as MeetingMeta;
  const segs: Segment[] = [
    { id: 's1', ch: 'them', t0: 0, t1: 4_000, text: 'un', spk: 'them1' },
    { id: 's2', ch: 'them', t0: 50_000, t1: 55_000, text: 'deux', spk: 'them2' },
    { id: 's3', ch: 'them', t0: 60_000, t1: 64_000, text: 'trois', spk: 'them2' },
  ];
  const p = planSplit(meta, segs, 's2', 'new');
  assert.deepEqual(p.keep.map((s) => s.id), ['s1']);
  assert.deepEqual(p.move.map((s) => [s.id, s.t0]), [['s2', 0], ['s3', 10_000]]);
  assert.equal(p.newMeta.startedAt, 5_050_000);
  assert.equal(p.newMeta.title, 'Comité (suite)');
  assert.deepEqual(Object.keys(p.newMeta.voices!), ['them2']);
  assert.deepEqual(p.newMeta.bookmarks.map((b) => b.t), [20_000]);
  assert.equal(p.keepPatch.durationMs, 4_000);
  assert.throws(() => planSplit(meta, segs, 's1', 'x'));
});

test('mode confidentiel : seul l’ordinateur lui-même reste joignable', () => {
  for (const ok of ['http://127.0.0.1:8123/inference', 'http://localhost:11434/v1/models', 'app://minute/index.html', 'minute-audio://m/a.wav', 'blob:app://minute/x', 'data:text/plain,a'])
    assert.equal(isLocalUrl(ok), true, ok);
  for (const ko of ['https://api.groq.com/openai/v1/audio/transcriptions', 'https://www.googleapis.com/calendar/v3', 'http://192.168.1.10:8080/', 'https://127.0.0.1.evil.com/', 'pas une url'])
    assert.equal(isLocalUrl(ko), false, ko);
  // le message aux participants ne promet que ce que l'app garantit
  assert.match(participantNotice(true, 'Camille'), /Camille utilise Minute.*sur son ordinateur.*aucun son ni aucun texte/);
  assert.match(participantNotice(false, 'Moi'), /^Pour information : J’utilise Minute.*service en ligne.*mon ordinateur/);
  assert.doesNotMatch(participantNotice(false, 'Camille'), /audio/);
});

test('rapport de problème : dossiers, clés et e-mails sont masqués', () => {
  const raw = `${homedir()}\Documents\Minute a échoué ; clé gsk_abcdefghijklmnopqrstu1234 ; sk-ant-api03-XYZxyz0123456789abc ; écrire à jean.dupont@exemple.fr ; Bearer abcdefghijklmnopqrs`;
  const out = sanitize(raw);
  assert.ok(out.startsWith('~'));
  assert.doesNotMatch(out, /gsk_|sk-ant|jean\.dupont|abcdefghijklmnopqrs/);
  assert.match(out, /<clé masquée>.*<clé masquée>.*<e-mail>.*Bearer <masqué>/);
});

test('voix : un petit groupe (variante de la même voix) est rendu à la voix principale ; un groupe nommé reste', () => {
  let seed = 23;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  const main = Array.from({ length: 64 }, rnd);
  const other = Array.from({ length: 64 }, rnd);
  const meta = { id: 'm', speakers: { me: 'Moi', them: 'Participants' }, voices: {} as Record<string, Voice> } as MeetingMeta;
  const segs: Segment[] = [];
  const v = new Voices({
    dir: () => null,
    meta: () => meta,
    segments: () => segs,
    setVoices: (_id, x) => (meta.voices = x),
    putSegment: (_id, seg) => {
      const i = segs.findIndex((x) => x.id === seg.id);
      if (i >= 0) segs[i] = seg;
    },
  });
  const add = (i: number, e: number[], ms = 4_000) => {
    const seg: Segment = { id: `s${i}`, ch: 'them', t0: i * 10_000, t1: i * 10_000 + ms, text: 't' };
    seg.spk = v.assign('m', seg, e);
    segs.push(seg);
  };
  // la voix principale parle 40 s ; deux phrases « à côté » (autre ton) forment un petit groupe de 6 s
  for (let i = 0; i < 10; i++) add(i, main.map((x) => x + 0.3 * rnd()));
  add(10, main.map((x, k) => 0.35 * x + other[k] + 0.2 * rnd()), 3_000);
  add(11, main.map((x, k) => 0.35 * x + other[k] + 0.2 * rnd()), 3_000);
  assert.equal(Object.keys(meta.voices!).length, 2, 'deux groupes en direct');
  // en réunion : le petit groupe n'est pas absorbé tant qu'il n'a pas 2 minutes
  assert.equal(v.consolidate('m').length, 0);
  // groupe nommé par l'utilisateur : jamais absorbé
  const small = segs[10].spk!;
  meta.voices![small] = { ...meta.voices![small], name: 'Invité' };
  v.refine('m');
  assert.equal(Object.keys(meta.voices!).length, 2);
  // sans nom : rendu à la voix principale en fin de réunion
  const segs2 = segs.map((s) => ({ ...s, spk: undefined }));
  segs.length = 0;
  meta.voices = {};
  const v2 = new Voices({
    dir: () => null,
    meta: () => meta,
    segments: () => segs,
    setVoices: (_id, x) => (meta.voices = x),
    putSegment: (_id, seg) => {
      const i = segs.findIndex((x) => x.id === seg.id);
      if (i >= 0) segs[i] = seg;
    },
  });
  seed = 23;
  const again = segs2.map((s, i) => (i < 10 ? main.map((x) => x + 0.3 * rnd()) : main.map((x, k) => 0.35 * x + other[k] + 0.2 * rnd())));
  segs2.forEach((s, i) => {
    s.spk = v2.assign('m', s, again[i]);
    segs.push(s);
  });
  v2.refine('m');
  assert.equal(Object.keys(meta.voices!).length, 1);
  assert.equal(new Set(segs.map((s) => s.spk)).size, 1);
});

test('groupage Groq : plusieurs phrases en une requête, chacune retrouve son texte', () => {
  const tone = (sec: number) => pcm16ToWav(Buffer.alloc(Math.round(sec * 16000) * 2, 1));
  const { wav, spans } = packWavs([tone(2), tone(3), tone(1.5)]);
  assert.equal(spans.length, 3);
  assert.deepEqual(spans.map((s) => +s.start.toFixed(2)), [0, 2.5, 6]);
  assert.equal(+spans[2].end.toFixed(2), 7.5);
  assert.equal(wav.length, 44 + Math.round(7.5 * 16000) * 2);
  // Whisper a fait un seul segment à cheval sur les deux premières phrases : les mots horodatés tranchent
  const r = {
    text: 'Bonjour à tous. On commence ? Oui.',
    noSpeech: 0.01,
    avgLogprob: -0.2,
    compression: 1.2,
    language: 'fr',
    segments: [
      { start: 0, end: 5.2, text: ' Bonjour à tous. On commence ?', noSpeech: 0.01, avgLogprob: -0.2, compression: 1.2 },
      { start: 6.1, end: 7.2, text: ' Oui.', noSpeech: 0.02, avgLogprob: -0.3, compression: 1 },
    ],
    words: [
      { start: 0.1, end: 0.6 },
      { start: 0.7, end: 0.8 },
      { start: 0.9, end: 1.4 },
      { start: 2.7, end: 2.9 },
      { start: 3.0, end: 3.8 },
      { start: 6.2, end: 6.6 },
    ],
  };
  const parts = splitPacked(r, spans);
  assert.deepEqual(parts.map((p) => p.text), ['Bonjour à tous.', 'On commence ?', 'Oui.']);
  assert.ok(parts.every((p) => p.language === 'fr' && p.noSpeech < 0.1));
  // une phrase où Whisper n'a rien entendu : texte vide (elle sera retirée comme d'habitude)
  const empty = splitPacked({ ...r, segments: [r.segments[0]], words: r.words.slice(0, 5) }, spans);
  assert.equal(empty[2].text, '');
});

test('quota Groq : le budget suit le reste réel annoncé par Groq (même clé partagée avec une autre app)', () => {
  assert.equal(parseGroqDuration('2m46.5s'), 166_500);
  assert.equal(parseGroqDuration('15h7m12s'), 54_432_000);
  assert.equal(parseGroqDuration('800ms'), 800);
  assert.ok(Number.isNaN(parseGroqDuration(null)));
  const headers = (audioLeft: number, requestsLeft = 740) =>
    new Headers({
      'x-ratelimit-limit-audio-seconds': '7200',
      'x-ratelimit-remaining-audio-seconds': String(audioLeft),
      'x-ratelimit-limit-requests': '2000',
      'x-ratelimit-remaining-requests': String(requestsLeft),
      'x-ratelimit-reset-requests': '15h7m12s',
    });
  // compte presque vide (une autre application a tout consommé) : Minute attend, sans rien avoir envoyé lui-même
  const b = new Budget();
  b.observeHeaders(headers(150));
  const wait = b.delayFor(12, 'final');
  assert.ok(wait > 0 && wait < 60_000, `attente ${wait}`);
  assert.equal(b.lastReason, 'audio');
  assert.equal(b.delayFor(3, 'interim'), Infinity); // pas d'aperçu en direct
  assert.ok(b.pressure() > 0.9); // → les phrases sont groupées
  // compte plein : envoi immédiat, aperçus permis
  const full = new Budget();
  full.observeHeaders(headers(7200));
  assert.equal(full.delayFor(4, 'final'), 0);
  assert.equal(full.delayFor(4, 'interim'), 0);
  assert.ok(full.pressure() < 0.05);
  // requêtes du jour presque épuisées : tout est groupé, les aperçus s'arrêtent, les 3 dernières sont gardées
  const day = new Budget();
  day.observeHeaders(headers(7200, 250));
  assert.equal(day.pressure(), 1);
  assert.equal(day.delayFor(4, 'interim'), Infinity);
  assert.equal(day.delayFor(4, 'final'), 0);
  const last = new Budget();
  last.observeHeaders(headers(7200, 3));
  // estimation seule : on retente Groq au bout d'une minute au plus (un vrai 429 fera attendre plus)
  assert.equal(last.delayFor(4, 'final'), PROBE_EVERY);
  assert.equal(last.lastReason, 'day');
  last.block(2 * 3_600_000);
  assert.ok(last.delayFor(4, 'final') > 3_600_000); // refus réel de Groq (retry-after) : respecté tel quel
});

test('serveur personnel : l’adresse saisie donne toujours la bonne route OpenAI', () => {
  assert.equal(sttEndpoint('http://asgard:8000'), 'http://asgard:8000/v1/audio/transcriptions');
  assert.equal(sttEndpoint('http://asgard:8000/'), 'http://asgard:8000/v1/audio/transcriptions');
  assert.equal(sttEndpoint('http://100.64.0.7:8000/v1'), 'http://100.64.0.7:8000/v1/audio/transcriptions');
  assert.equal(sttEndpoint('https://stt.exemple.fr/v1/audio/transcriptions'), 'https://stt.exemple.fr/v1/audio/transcriptions');
  assert.equal(sttEndpoint(), 'https://api.groq.com/openai/v1/audio/transcriptions');
});

test('mode de transcription : en ligne (Groq) ou hors ligne (serveur), chacun garde ses réglages', () => {
  // réglages d'avant le choix : le serveur configuré passait déjà en premier, il reste le mode actif
  assert.equal(sttModeOf({ sttServerUrl: 'https://asgard.ts.net:8454' }), 'server');
  assert.equal(sttModeOf({ sttServerUrl: '  ' }), 'cloud');
  assert.equal(sttModeOf({ sttServerUrl: '' }), 'cloud');
  // le choix explicite l'emporte, même avec l'adresse du serveur enregistrée
  assert.equal(sttModeOf({ sttMode: 'cloud', sttServerUrl: 'https://asgard.ts.net:8454' }), 'cloud');
  assert.equal(sttModeOf({ sttMode: 'server', sttServerUrl: '' }), 'server');

  const server = { sttMode: 'server' as const, sttServerUrl: 'https://asgard.ts.net:8454', privacyMode: false };
  const cloud = { ...server, sttMode: 'cloud' as const };
  // hors ligne : l'adresse suffit, la clé Groq n'est pas demandée
  assert.equal(sttMissing(server, false), null);
  assert.match(sttMissing({ ...server, sttServerUrl: '' }, true) ?? '', /serveur/);
  // en ligne : la clé Groq est demandée, l'adresse du serveur ne sert pas
  assert.equal(sttMissing(cloud, true), null);
  assert.match(sttMissing(cloud, false) ?? '', /Groq/);
  // mode confidentiel : ni l'un ni l'autre
  assert.equal(sttMissing({ ...cloud, privacyMode: true }, false), null);
});

test('compte-rendu d’une longue réunion : chaque requête, synthèse comprise, tient dans le débit du modèle', () => {
  const OVERHEAD = 900;
  // Groq gratuit (8 000 tokens/min, marge de 15 %) : réunions de 30 min à 4 h
  for (const perRequest of [6_800, 14_000]) {
    for (const total of [5_000, 21_000, 60_000, 120_000]) {
      const p = planLongSummary(total, perRequest);
      assert.equal(p.parts, Math.ceil(total / p.chunkTokens));
      // lecture d'une partie : le texte, ses notes et le raisonnement du modèle
      assert.ok(p.chunkTokens + 400 + p.noteTokens + 700 <= perRequest || p.parts > 20, `lecture ${total}/${perRequest}`);
      // synthèse : toutes les notes + le compte-rendu demandé (sauf réunions extrêmes, où les notes sont au plancher)
      if (p.noteTokens > 150) assert.ok(p.parts * p.noteTokens + OVERHEAD + p.finalMax <= perRequest, `synthèse ${total}/${perRequest}`);
    }
  }
  // la réunion d'1 h 12 qui échouait : 5 à 6 parties, des notes de plusieurs centaines de mots chacune
  const real = planLongSummary(21_000, 6_800);
  assert.ok(real.parts >= 5 && real.parts <= 6 && real.noteTokens >= 500);
});

test('« dit par quelqu’un d’autre » : le passage sélectionné est coupé aux mots entiers et change de voix', () => {
  let n = 0;
  const newId = () => `n${++n}`;
  const voices: Record<string, Voice> = { me1: { n: 0, owner: true }, them1: { n: 1, name: 'Camille' } };
  const segs: Segment[] = [
    { id: 'a', ch: 'me', t0: 0, t1: 9_000, text: 'On lance la campagne lundi. Oui, je suis d’accord ! Et le budget ?', spk: 'me1', audio: 'a.wav' },
    { id: 'b', ch: 'them', t0: 4_000, t1: 6_000, text: 'Parfait.', spk: 'them1' },
    { id: 'c', ch: 'me', t0: 9_500, t1: 12_000, text: 'Je regarde ça demain.', spk: 'me1' },
  ];
  // sélection au milieu d'un mot, à l'envers : « Oui, je suis d’accord ! » passe à Camille
  const text = segs[0].text;
  const plan = planReassign(segs, voices, { segId: 'a', offset: text.indexOf('accord') + 3 }, { segId: 'a', offset: text.indexOf('Oui') + 1 }, 'them1', newId)!;
  assert.deepEqual(
    plan.put.map((s) => [s.id, s.text, s.spk, !!s.manual]),
    [
      ['a', 'On lance la campagne lundi.', 'me1', false],
      ['n1', 'Oui, je suis d’accord !', 'them1', true],
      ['n2', 'Et le budget ?', 'me1', false],
    ],
  );
  assert.equal(plan.spk, 'them1');
  assert.equal(plan.voices, undefined);
  // les temps restent dans l'extrait d'origine, dans l'ordre, et l'audio suit chaque morceau
  const [h, m, tl] = plan.put;
  assert.ok(h.t0 === 0 && h.t1 === m.t0 && m.t1 === tl.t0 && tl.t1 === 9_000 && h.t1 > 0 && m.t1 > m.t0);
  assert.ok(plan.put.every((s) => s.audio === 'a.wav' && s.ch === 'me'));
  // l'affichage suit : trois tours au lieu d'un pour ce bloc
  const after = [...segs.filter((s) => s.id !== 'a'), ...plan.put].sort((x, y) => x.t0 - y.t0);
  assert.deepEqual(toTurns(after).map((t) => t.spk), ['me1', 'them1', 'them1', 'me1']); // la fin du bloc rejoint la phrase suivante de la même voix

  // « nouvelle voix » : de la fin d'un extrait au début du suivant du même canal, l'extrait de l'autre canal ne bouge pas
  const p2 = planReassign(segs, voices, { segId: 'a', offset: text.indexOf('Et le') }, { segId: 'c', offset: 'Je regarde'.length }, 'new', newId)!;
  assert.equal(p2.spk, 'me2');
  assert.deepEqual(p2.voices!.me2, { n: 2 });
  assert.deepEqual(
    p2.put.map((s) => [s.id, s.text, s.spk]),
    [
      ['a', 'On lance la campagne lundi. Oui, je suis d’accord !', 'me1'],
      ['n3', 'Et le budget ?', 'me2'],
      ['c', 'Je regarde', 'me2'],
      ['n4', 'ça demain.', 'me1'],
    ],
  );
  // extrait entier : il garde son identifiant, seule la voix change ; sélection vide ou voix inconnue : rien
  const p3 = planReassign(segs, voices, { segId: 'c', offset: 0 }, { segId: 'c', offset: 99 }, 'them1', newId)!;
  assert.deepEqual(p3.put.map((s) => [s.id, s.text, s.spk, s.manual]), [['c', 'Je regarde ça demain.', 'them1', true]]);
  assert.equal(planReassign(segs, voices, { segId: 'c', offset: 3 }, { segId: 'c', offset: 3 }, 'them1', newId), null); // sélection vide
  assert.equal(planReassign(segs, voices, { segId: 'c', offset: 0 }, { segId: 'c', offset: 5 }, 'inconnue', newId), null);
  assert.equal(planReassign(segs, voices, { segId: 'zzz', offset: 0 }, { segId: 'c', offset: 5 }, 'them1', newId), null);
});

test('voix : un intervenant choisi à la main n’est pas remis en cause en fin de réunion', () => {
  let seed = 31;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  const a = Array.from({ length: 64 }, rnd);
  const meta = { id: 'm', speakers: { me: 'Moi', them: 'Participants' }, voices: {} as Record<string, Voice> } as MeetingMeta;
  const segs: Segment[] = [];
  const v = new Voices({
    dir: () => null,
    meta: () => meta,
    segments: () => segs,
    setVoices: (_id, x) => (meta.voices = x),
    putSegment: (_id, seg) => {
      const i = segs.findIndex((x) => x.id === seg.id);
      if (i >= 0) segs[i] = seg;
    },
  });
  for (let i = 0; i < 8; i++) {
    const seg: Segment = { id: `s${i}`, ch: 'them', t0: i * 10_000, t1: i * 10_000 + 5_000, text: 't' };
    seg.spk = v.assign('m', seg, a.map((x) => x + 0.25 * rnd()));
    segs.push(seg);
  }
  // l'utilisateur dit : l'extrait 3 est une autre personne (voix créée à la main, sans empreinte)
  meta.voices = { ...meta.voices!, them9: { n: 2, name: 'Giorgia' } };
  segs[3] = { ...segs[3], spk: 'them9', manual: true };
  v.refine('m');
  assert.equal(segs[3].spk, 'them9');
  assert.equal(meta.voices!.them9?.name, 'Giorgia');
  assert.equal(new Set(segs.filter((s) => !s.manual).map((s) => s.spk)).size, 1);
});

// --- échange d'une réunion entre deux Minute (Mac ↔ Windows)
const xMeta = (): MeetingMeta => ({
  id: 'x1',
  title: 'Point budget',
  titleIsAuto: false,
  startedAt: new Date(2026, 10, 3, 15, 40).getTime(),
  durationMs: 101 * 60_000,
  status: 'done',
  source: 'minute',
  speakers: { me: 'Moi', them: 'Participants' },
  notes: 'Relancer Capucine.',
  bookmarks: [{ id: 'b1', t: 65_000, label: 'Budget' }],
  summary: { markdown: '## En bref\nRéunion courte.\n\n## Points clés\n### Budget\n- moins de 35 000 €', generatedAt: 0, provider: 'groq', model: 'x' },
  wordCount: 0,
  preview: '',
  hasAudio: true,
  language: 'fr',
  voices: { v1: { n: 1 }, v2: { n: 2, name: 'Marco' } },
});
const xSegs = (): Segment[] => [
  { id: 'a', ch: 'me', t0: 0, t1: 4000, text: 'Bonjour à tous.' },
  { id: 'b', ch: 'them', spk: 'v1', t0: 38_000, t1: 42_000, text: 'Tu peux te connecter ?' },
  { id: 'c', ch: 'them', spk: 'v2', t0: 65_000, t1: 70_000, text: 'Le budget est serré.', audio: 'c.wav' },
  { id: 'd', ch: 'me', t0: 3_700_000, t1: 3_705_000, text: 'On se revoit jeudi.' },
];

test('transfert : un export Markdown de Minute se réimporte (date, compte-rendu, notes, moments, voix)', () => {
  const meta = xMeta();
  const r = parseMinuteMarkdown(meetingToMarkdown(meta, xSegs()), { meName: 'Moi', themName: 'Participants', language: 'fr', fallbackStart: 0 });
  assert.equal(r.meta.title, 'Point budget');
  assert.equal(r.meta.startedAt, meta.startedAt);
  assert.equal(r.meta.durationMs, meta.durationMs);
  assert.equal(r.meta.summary?.markdown, meta.summary!.markdown);
  assert.equal(r.meta.notes, meta.notes);
  assert.deepEqual(r.meta.bookmarks.map((b) => [b.t, b.label]), [[65_000, 'Budget']]);
  assert.deepEqual(
    r.segments.map((s) => [s.ch, s.t0, s.text, voiceLabel(r.meta, s.ch, s.spk)]),
    [
      ['me', 0, 'Bonjour à tous.', 'Moi'],
      ['them', 38_000, 'Tu peux te connecter ?', 'Participant A'],
      ['them', 65_000, 'Le budget est serré.', 'Marco'],
      ['me', 3_700_000, 'On se revoit jeudi.', 'Moi'],
    ],
  );
  assert.ok(r.segments.every((s) => s.t1 >= s.t0));
  assert.throws(() => parseMinuteMarkdown('Bonjour', { meName: '', themName: '', language: 'fr', fallbackStart: 0 }));
  assert.equal(parseDurationLabel('1 h 41'), 101 * 60_000);
  assert.equal(parseDurationLabel('2h'), 120 * 60_000);
  assert.equal(parseDurationLabel('41 min'), 41 * 60_000);
});

test('transfert : un fichier .minute garde tout sauf l’audio', () => {
  const pending: Segment = { id: 'p', ch: 'them', t0: 5000, t1: 6000, text: '', pending: true, audio: 'p.wav' };
  const b = toBundle({ ...xMeta(), status: 'recording', deletedAt: 1 }, [...xSegs(), pending], '0.6.12');
  const r = parseBundle(JSON.stringify(b));
  assert.equal(r.meta.status, 'done');
  assert.equal(r.meta.hasAudio, false);
  assert.equal(r.meta.deletedAt, undefined);
  assert.deepEqual(r.meta.voices, xMeta().voices);
  assert.equal(r.meta.summary?.markdown, xMeta().summary!.markdown);
  assert.deepEqual(r.segments.map((s) => s.id), ['a', 'b', 'c', 'd']);
  assert.ok(r.segments.every((s) => !('audio' in s) && !('pending' in s)));
  assert.throws(() => parseBundle('{"format":"autre"}'), /réunion Minute/);
  assert.throws(() => parseBundle(JSON.stringify({ ...b, version: 99 })), /plus récente/);
});
