// Prova delle funzioni contro l'emulatore Firestore: npm run e2e (dalla radice).
// Chiama i gestori con .run e sostituisce l'invio push, così non serve un servizio di notifiche vero.
import assert from 'node:assert/strict';
import webpush from 'web-push';

process.env.TZ = 'Europe/Rome';
process.env.GCLOUD_PROJECT = 'demo-turni';
const chiavi = webpush.generateVAPIDKeys();
Object.assign(process.env, { VAPID_PUBLIC: chiavi.publicKey, VAPID_PRIVATE: chiavi.privateKey, CODICE_CIRCOLO: 'codice-prova' });
const inviate = [];
webpush.sendNotification = async (sub, payload) => { inviate.push({ endpoint: sub.endpoint, ...JSON.parse(payload) }); };

const { promemoria, attivita, elenco, chiavi: passaggiChiavi, entra, incasso, incassiMancanti } = await import('./index.js');
const { getFirestore } = await import('firebase-admin/firestore');
const { iso } = await import('./calendario.js');
const db = getFirestore();

const ANNA = { id: 'anna', nome: 'Anna Rossi' };
const BRUNO = { id: 'bruno', nome: 'Bruno Bianchi' };
for (const [uid, p] of [['anna', ANNA], ['bruno', BRUNO], ['capo', { id: 'capo', nome: 'Capo Circolo' }]]) {
  await db.doc(`persone/chiave-${uid}`).set({ ...p });
  await db.doc(`dispositivi/${uid}`).set({ id: p.id, segreto: `chiave-${uid}` });
  await db.doc(`promemoria/${uid}`).set({ id: p.id, endpoint: `https://push.prova/${uid}`, p256dh: 'x', auth: 'y' });
}

const G = '2026-10-10';
let n = 0;
const evento = (prima, dopo, authId) => ({
  // Un secondo di distanza fra un evento e l'altro: l'ordine dello storico non dipende dalla velocità della prova.
  id: `ev${++n}`, time: new Date(Date.UTC(2026, 8, 30, 12, 0, n)).toISOString(), params: { giorno: G }, authId, authType: 'unknown',
  data: { before: { data: () => prima ?? undefined }, after: { data: () => dopo ?? undefined } },
});
const storico = async () => (await db.collection('attivita').get()).docs.map((d) => d.data())
  .sort((a, b) => a.quando.toMillis() - b.quando.toMillis()); // stesso istante (prende/cede): resta l'ordine degli id

// Segna, cerca sostituto (avvisa tutti tranne Anna), Bruno prende (avvisa Anna), l'admin toglie.
await attivita.run(evento(null, ANNA, 'anna'));
await attivita.run(evento(ANNA, { ...ANNA, cedo: true }, 'anna'));
assert.deepEqual(inviate.map((i) => i.endpoint).sort(), ['https://push.prova/bruno', 'https://push.prova/capo']);
assert.equal(inviate[0].titolo, 'Cercasi sostituto');
inviate.length = 0;
await attivita.run(evento({ ...ANNA, cedo: true }, BRUNO, 'bruno'));
assert.deepEqual(inviate, [{ endpoint: 'https://push.prova/anna', titolo: 'Turno passato',
  testo: 'Bruno Bianchi ha preso il tuo turno di sabato 10 ottobre.' }]);
await attivita.run(evento(BRUNO, null, 'capo'));
await attivita.run(evento(null, ANNA, undefined)); // console Firebase
assert.deepEqual((await storico()).map((r) => `${r.socio}:${r.azione}`),
  ['anna:segna', 'anna:cerca', 'bruno:prende', 'anna:cede', 'bruno:tolto-admin', 'anna:segna']);

// Lo stesso evento consegnato due volte non duplica le righe.
const doppio = evento(null, BRUNO, 'bruno');
await attivita.run(doppio);
await attivita.run(doppio);
assert.equal((await storico()).length, 7);

// Promemoria come prima: turno domani → avviso solo ad Anna; telefono non più suo → iscrizione cancellata.
// Se oggi manca una settimana o un giorno al mese nuovo arriva anche l'avviso a tutti: qui non conta.
const delMese = (i) => i.titolo.startsWith('Manca ');
inviate.length = 0;
const domani = new Date(); domani.setDate(domani.getDate() + 1);
await db.doc(`turni/${iso(domani)}`).set(ANNA);
await db.doc('promemoria/vecchio').set({ id: 'anna', endpoint: 'https://push.prova/vecchio', p256dh: 'x', auth: 'y' });
await promemoria.run({});
assert.deepEqual(inviate.filter((i) => !delMese(i)).map((i) => i.endpoint), ['https://push.prova/anna']);
assert.equal(inviate[0].titolo, 'Domani hai il turno al circolo');
assert.equal((await db.doc('promemoria/vecchio').get()).exists, false);

// Stesso telefono con due iscrizioni (account anonimo rifatto): un solo avviso, all'ultima; la vecchia si cancella.
inviate.length = 0;
await db.doc('dispositivi/anna2').set({ id: 'anna', segreto: 'chiave-anna' });
await db.doc('promemoria/anna2').set({ id: 'anna', endpoint: 'https://push.prova/anna', p256dh: 'x', auth: 'y' });
await promemoria.run({});
assert.deepEqual(inviate.filter((i) => !delMese(i)).map((i) => i.endpoint), ['https://push.prova/anna']);
assert.equal((await db.doc('promemoria/anna').get()).exists, false);
assert.equal((await db.doc('promemoria/anna2').get()).exists, true);

// Turno di domani senza id (modificato a mano dalla console): non arriva nessun avviso, a nessuno.
inviate.length = 0;
await db.doc(`turni/${iso(domani)}`).set({ nome: 'Senza id' });
await promemoria.run({});
assert.deepEqual(inviate.filter((i) => !delMese(i)), []);

// Il 31 ottobre (alle 9): domani è il 1° novembre → l'avviso del mese arriva a tutti i telefoni con i promemoria.
inviate.length = 0;
const VeraData = Date;
globalThis.Date = class extends VeraData { constructor(...a) { super(...(a.length ? a : [2026, 9, 31, 9])); } };
try { await promemoria.run({}); } finally { globalThis.Date = VeraData; }
assert.deepEqual(inviate.map((i) => i.endpoint).sort(), ['https://push.prova/anna', 'https://push.prova/bruno', 'https://push.prova/capo']);
assert.equal(inviate[0].titolo, 'Manca un giorno a novembre 2026');

// Storico iniziale: una riga "segna" (importata) per ogni turno che non ha già un "segna"; rilanciabile.
const { execFileSync } = await import('node:child_process');
const { mkdtempSync, readdirSync, readFileSync } = await import('node:fs');
const { tmpdir } = await import('node:os');
const cartella = mkdtempSync(`${tmpdir()}/backup-`);
await db.doc('turni/2026-11-07').set(BRUNO);
await db.doc(`turni/${G}`).set(ANNA); // G ha già un "segna" dalla funzione: non va importato di nuovo
const importa = () => execFileSync('node', ['functions/importa-storico.js'], { env: { ...process.env, CARTELLA_BACKUP: cartella }, stdio: 'inherit' });
importa();
const imp = (await db.doc('attivita/import-2026-11-07').get());
assert.equal(imp.data().importato, true);
assert.equal(imp.data().azione, 'segna');
assert.equal(imp.data().quando.toMillis(), (await db.doc('turni/2026-11-07').get()).createTime.toMillis());
assert.equal((await db.doc(`attivita/import-${G}`).get()).exists, false);
assert.equal((await db.doc(`attivita/import-${iso(domani)}`).get()).exists, false); // turno senza id: saltato
const quante = (await db.collection('attivita').get()).size;
importa();
assert.equal((await db.collection('attivita').get()).size, quante);
const backup = readdirSync(cartella).filter((f) => f.startsWith('backup-')).sort();
assert.equal(backup.length, 2); // ogni lancio tiene il suo backup
const [file] = backup;
assert.ok(JSON.parse(readFileSync(`${cartella}/${file}`, 'utf8')).turni['2026-11-07']);

// Elenco dei soci: id → nome, senza chiavi; dopo un reset PIN (due profili con lo stesso id) un socio solo.
await db.doc('persone/chiave-anna-nuova').set({ ...ANNA });
await elenco.run({});
assert.deepEqual((await db.doc('elenco/soci').get()).data(),
  { soci: { anna: 'Anna Rossi', bruno: 'Bruno Bianchi', capo: 'Capo Circolo' } });
await db.doc('persone/chiave-bruno').delete();
await elenco.run({});
assert.deepEqual(Object.keys((await db.doc('elenco/soci').get()).data().soci).sort(), ['anna', 'capo']);

// Chiavi: l'admin dà un mazzo ad Anna, lei lo dà a Bruno (avviso a Bruno), Bruno conferma.
const evChiavi = (prima, dopo, authId) => ({ ...evento(prima, dopo, authId), params: {} });
await db.doc('elenco/soci').set({ soci: { anna: 'Anna Rossi', bruno: 'Bruno Bianchi' } });
const ha = { chi: { anna: 1 }, richieste: {} };
const consegna = { chi: { anna: 1 }, richieste: { anna: { da: 'anna', a: 'bruno' } } };
await db.doc('persone/chiave-bruno').set({ ...BRUNO }); // tolto dalla prova dell'elenco
inviate.length = 0;
await passaggiChiavi.run(evChiavi(null, ha, 'capo'));
await passaggiChiavi.run(evChiavi(ha, consegna, 'anna'));
assert.deepEqual(inviate.map((i) => `${i.endpoint} ${i.titolo}`), ['https://push.prova/bruno Chiavi del circolo']);
await passaggiChiavi.run(evChiavi(consegna, { chi: { bruno: 1 }, richieste: {} }, 'bruno'));
const passaggi = (await db.collection('storico-chiavi').get()).docs.map((d) => d.data())
  .sort((a, b) => a.quando.toMillis() - b.quando.toMillis());
assert.deepEqual(passaggi.map((r) => `${r.nome}:${r.azione}:${r.altro ?? ''}`),
  ['Anna Rossi:assegna:', 'Bruno Bianchi:riceve:Anna Rossi']);

// Ingresso: nome + PIN giusti collegano il telefono; gli errori si contano per nome e dopo 5 si aspetta.
const { chiave, idTentativi } = await import('./profilo.js');
const prova = (uid, data) => entra.run({ auth: { uid }, data });
const errore = async (uid, data) => { try { await prova(uid, data); } catch (e) { return e.code; } assert.fail('doveva fallire'); };
await db.doc(`persone/${await chiave('Dina Neri', '1234')}`).set({ id: 'dina', nome: 'Dina Neri' });
await db.doc('elenco/soci').set({ soci: { dina: 'Dina Neri' } });
await db.doc('impostazioni/iscrizioni').delete();
assert.deepEqual(await prova('tel1', { nome: 'Dina Neri', pin: '0000' }), { iscrizioni: false });
const giusto = await prova('tel1', { nome: 'dina  NERI', pin: '1234' });
assert.deepEqual(giusto, { io: { id: 'dina', nome: 'Dina Neri', segreto: await chiave('Dina Neri', '1234') } });
assert.deepEqual((await db.doc('dispositivi/tel1').get()).data(), { id: 'dina', segreto: giusto.io.segreto });
assert.equal((await db.doc(`tentativi/${idTentativi('Dina Neri')}`).get()).exists, false); // PIN giusto: conto azzerato
for (const pin of ['0001', '0002', '0003', '0004', '0005']) await prova(`x${pin}`, { nome: 'Dina Neri', pin });
assert.equal(await errore('x6', { nome: 'Dina Neri', pin: '1234' }), 'resource-exhausted'); // bloccato anche col PIN giusto
assert.equal((await db.doc('dispositivi/x6').get()).exists, false);
assert.equal(await errore('x7', { nome: 'Dina Neri', pin: '12' }), 'invalid-argument');
try { await prova('x9', { nome: 'Dina Neri', pin: '1234' }); } catch (e) { assert.deepEqual(e.details, { minuti: 15 }); }
// Un nome che non è di nessun socio non si conta: non rivela nulla.
for (let i = 0; i < 7; i++) await prova(`y${i}`, { nome: 'Nessuno Mai', pin: '0000' });
assert.equal((await db.doc(`tentativi/${idTentativi('Nessuno Mai')}`).get()).exists, false);
// Dopo l'attesa si riprova (qui: ultimo errore spostato indietro di 16 minuti).
await db.doc(`tentativi/${idTentativi('Dina Neri')}`).update({ ultimo: new Date(Date.now() - 16 * 60e3) });
assert.equal((await prova('x8', { nome: 'Dina Neri', pin: '1234' })).io.id, 'dina');

// A 20 errori il nome è fermo anche col tempo e col PIN giusto; l'admin (capo) riceve un avviso, una volta sola.
await db.doc('admin/capo').set({ chiave: 'x' });
await db.doc(`tentativi/${idTentativi('Dina Neri')}`).set({ errori: 18, ultimo: new Date(Date.now() - 2 * 3600e3) });
inviate.length = 0;
await prova('z1', { nome: 'Dina Neri', pin: '0009' }); // 19
await db.doc(`tentativi/${idTentativi('Dina Neri')}`).update({ ultimo: new Date(Date.now() - 2 * 3600e3) });
await prova('z2', { nome: 'Dina Neri', pin: '0010' }); // 20: fermo
assert.deepEqual(inviate.map((i) => `${i.endpoint} ${i.titolo}`), ['https://push.prova/capo Troppi PIN sbagliati']);
assert.match(inviate[0].testo, /Dina Neri/);
await db.doc(`tentativi/${idTentativi('Dina Neri')}`).update({ ultimo: new Date(Date.now() - 400 * 24 * 3600e3) });
try { await prova('z3', { nome: 'Dina Neri', pin: '1234' }); assert.fail(); } catch (e) { assert.deepEqual(e.details, { fermo: true }); }
assert.equal(inviate.length, 1);
await db.doc(`tentativi/${idTentativi('Dina Neri')}`).delete(); // come il reset PIN dell'admin
assert.equal((await prova('z4', { nome: 'Dina Neri', pin: '1234' })).io.id, 'dina');

// Iscrizione: solo col codice giusto e a iscrizioni aperte; il telefono già collegato non si reiscrive.
const ezio = { nome: 'ezio verdi', pin: '4321', codice: 'codice-prova' };
assert.equal(await errore('tel-ezio', ezio), 'permission-denied'); // chiuse
await db.doc('impostazioni/iscrizioni').set({ fino: new Date(Date.now() + 3600e3) });
assert.deepEqual(await prova('tel-ezio', { nome: 'Ezio Verdi', pin: '4321' }), { iscrizioni: true });
try { await prova('tel-ezio', { ...ezio, codice: 'sbagliato' }); assert.fail(); } catch (e) { assert.deepEqual(e.details, { motivo: 'link' }); }
assert.equal(await errore('tel1', ezio), 'permission-denied'); // tel1 è già il telefono di Dina
const nuovo = await prova('tel-ezio', ezio);
assert.deepEqual(nuovo.io, { id: 'tel-ezio', nome: 'Ezio Verdi', segreto: await chiave('Ezio Verdi', '4321') });
assert.deepEqual((await db.doc(`persone/${nuovo.io.segreto}`).get()).data(), { id: 'tel-ezio', nome: 'Ezio Verdi' });
assert.equal((await db.doc('dispositivi/tel-ezio').get()).data().id, 'tel-ezio');

// Incassi: chi può cosa, la storia, il turno segnato da solo, l'avviso al turnista.
const { serataAperta } = await import('./calendario.js');
const cassa = (uid, data) => incasso.run({ auth: { uid }, data });
const rifiuto = async (uid, data) => {
  try { await cassa(uid, data); } catch (e) { return e.details?.motivo; }
  assert.fail(`doveva essere rifiutato: ${JSON.stringify(data)}`);
};
const sposta = (g, n) => { const d = new Date(g.slice(0, 4), g.slice(5, 7) - 1, g.slice(8)); d.setDate(d.getDate() + n); return iso(d); };
const S = serataAperta(new Date(), '21:00');
const PRIMA = sposta(S, -1);
const DOPO = sposta(S, 1);
const numeri = { incasso: 31250, banconote: 6000, monete: 1000, cinquanta: 0 };
const motivo = 'contate le monete del barattolo';
const storiaDi = async (g) => (await db.collection(`incassi/${g}/storia`).orderBy('quando').get()).docs.map((d) => d.data());
await db.doc('impostazioni/circolo').set({ apre: '21:00', chiude: '00:00', chiusura: null });
for (const g of [S, PRIMA, DOPO]) { await db.recursiveDelete(db.doc(`incassi/${g}`)); await db.doc(`turni/${g}`).delete(); }
await db.doc('impostazioni/incassi').delete();

assert.equal(await rifiuto('anna', { azione: 'inserisci', giorno: S, ...numeri }), 'spenti');
await db.doc('impostazioni/incassi').set({ attivi: true, avvisoMancante: false, dal: PRIMA });
assert.equal(await rifiuto('sconosciuto', { azione: 'inserisci', giorno: S, ...numeri }), 'non-socio');
assert.equal(await rifiuto('anna', { azione: 'inserisci', giorno: S, ...numeri, incasso: -1 }), 'dati');
assert.equal(await rifiuto('anna', { azione: 'inserisci', giorno: S, ...numeri, incasso: 1.5 }), 'dati');
assert.equal(await rifiuto('anna', { azione: 'inserisci', giorno: PRIMA, ...numeri }), 'chiusa');
assert.equal(await rifiuto('capo', { azione: 'inserisci', giorno: DOPO, ...numeri }), 'chiusa'); // il futuro nemmeno l'admin

// Serata senza turno: chi inserisce diventa il turnista, nessun avviso.
inviate.length = 0;
assert.deepEqual(await cassa('anna', { azione: 'inserisci', giorno: S, ...numeri }), { ok: true });
assert.deepEqual((await db.doc(`turni/${S}`).get()).data(), ANNA);
assert.deepEqual(inviate, []);
await db.recursiveDelete(db.doc(`incassi/${S}`));

// Turno di Bruno, incasso inserito da Anna: avviso a Bruno, il turno resta suo.
await db.doc(`turni/${S}`).set(BRUNO);
await cassa('anna', { azione: 'inserisci', giorno: S, ...numeri });
const salvato = (await db.doc(`incassi/${S}`).get()).data();
assert.deepEqual({ ...salvato, inserito: null }, { ...numeri, turnista: BRUNO, inseritoDa: ANNA, inserito: null });
assert.ok(salvato.inserito.toMillis() > Date.now() - 60e3);
assert.deepEqual(inviate.map((i) => `${i.endpoint} ${i.titolo}`), ['https://push.prova/bruno Incasso inserito']);
assert.match(inviate[0].testo, /^Anna Rossi ha inserito l'incasso del tuo turno di .+: € 312,50\.$/);
assert.deepEqual((await db.doc(`turni/${S}`).get()).data(), BRUNO);
assert.equal(await rifiuto('bruno', { azione: 'inserisci', giorno: S, ...numeri }), 'esiste');

// Correzioni dell'incasso: chi l'ha inserito e il turnista, col motivo, con un valore diverso.
assert.equal(await rifiuto('anna', { azione: 'incasso', giorno: S, incasso: 32000 }), 'dati');
assert.equal(await rifiuto('anna', { azione: 'incasso', giorno: S, incasso: 31250, motivo }), 'uguale');
assert.equal(await rifiuto('tel1', { azione: 'incasso', giorno: S, incasso: 32000, motivo }), 'non-tuo'); // Dina
await cassa('bruno', { azione: 'incasso', giorno: S, incasso: 32000, motivo });
await cassa('anna', { azione: 'incasso', giorno: S, incasso: 32050, motivo: '  avevo sbagliato  ' });
// Fondo: chiunque, ma solo il più recente.
await cassa('tel1', { azione: 'fondo', giorno: S, banconote: 6000, monete: 1500, cinquanta: 0, motivo: 'aperitivo del pomeriggio' });
const storia = await storiaDi(S);
assert.deepEqual(storia.map((r) => `${r.chi.id}:${r.cosa}`), ['anna:inserito', 'bruno:incasso', 'anna:incasso', 'dina:fondo']);
assert.equal(storia[0].prima, null);
assert.deepEqual(storia[0].dopo, numeri);
assert.deepEqual(storia[1].prima, numeri);
assert.deepEqual(storia[1].dopo, { ...numeri, incasso: 32000 });
assert.equal(storia[2].motivo, 'avevo sbagliato');
assert.deepEqual(storia[3].dopo, { ...numeri, incasso: 32050, monete: 1500 });
assert.ok(storia.every((r) => r.quando.toMillis() > 0));
const dopoModifiche = (await db.doc(`incassi/${S}`).get()).data();
assert.equal(dopoModifiche.modificato, true);
assert.equal(dopoModifiche.incasso, 32050);
assert.equal(dopoModifiche.monete, 1500);

// Serata passata: solo l'admin inserisce e corregge; il fondo più recente resta quello di S.
assert.equal(await rifiuto('anna', { azione: 'inserisci', giorno: PRIMA, ...numeri }), 'chiusa');
await cassa('capo', { azione: 'inserisci', giorno: PRIMA, ...numeri });
assert.deepEqual((await db.doc(`turni/${PRIMA}`).get()).data(), { id: 'capo', nome: 'Capo Circolo' });
const fondo1 = { banconote: 100, monete: 0, cinquanta: 0, motivo };
assert.equal(await rifiuto('tel1', { azione: 'fondo', giorno: PRIMA, ...fondo1 }), 'non-ultimo');
assert.equal(await rifiuto('capo', { azione: 'incasso', giorno: PRIMA, incasso: 31250, motivo }), 'uguale');
await cassa('capo', { azione: 'fondo', giorno: PRIMA, ...fondo1 });
assert.equal(await rifiuto('anna', { azione: 'fondo', giorno: DOPO, ...fondo1 }), 'chiusa');
assert.equal(await rifiuto('anna', { azione: 'incasso', giorno: DOPO, incasso: 1, motivo }), 'chiusa');
assert.equal((await storiaDi(PRIMA)).length, 2);

// Spento: niente più scritture.
await db.doc('impostazioni/incassi').set({ attivi: false, avvisoMancante: false, dal: PRIMA });
assert.equal(await rifiuto('anna', { azione: 'fondo', giorno: S, ...fondo1 }), 'spenti');

// Avviso delle 11: ieri c'era un turno e manca l'incasso → al turnista e agli admin; mai con gli interruttori spenti,
// mai per le serate prima dell'accensione (dal), mai se l'incasso c'è.
const oggiM = new Date();
const IERI = iso(new Date(oggiM.getFullYear(), oggiM.getMonth(), oggiM.getDate() - 1));
await db.recursiveDelete(db.doc(`incassi/${IERI}`));
await db.doc(`turni/${IERI}`).set(ANNA);
await db.doc('impostazioni/circolo').set({ apre: '21:00', chiude: '00:00', chiusura: null });
const avvisiAlle11 = async (imp) => {
  await db.doc('impostazioni/incassi').set(imp);
  inviate.length = 0;
  await incassiMancanti.run({});
  return inviate.map((i) => i.endpoint).sort();
};
assert.deepEqual(await avvisiAlle11({ attivi: true, avvisoMancante: false, dal: IERI }), []);
assert.deepEqual(await avvisiAlle11({ attivi: false, avvisoMancante: true, dal: IERI }), []);
assert.deepEqual(await avvisiAlle11({ attivi: true, avvisoMancante: true, dal: iso(oggiM) }), []); // acceso oggi
assert.deepEqual(await avvisiAlle11({ attivi: true, avvisoMancante: true, dal: IERI }),
  ['https://push.prova/anna', 'https://push.prova/capo']);
assert.equal(inviate[0].titolo, 'Incasso mancante');
assert.match(inviate[0].testo, /^Manca l'incasso di .+ \(turno di Anna Rossi\): inseriscilo entro le 21:00\.$/);
await db.doc(`incassi/${IERI}`).set({ incasso: 100 });
assert.deepEqual(await avvisiAlle11({ attivi: true, avvisoMancante: true, dal: IERI }), []);
await db.recursiveDelete(db.doc(`incassi/${IERI}`));
await db.doc(`turni/${IERI}`).delete();
assert.deepEqual(await avvisiAlle11({ attivi: true, avvisoMancante: true, dal: IERI }), []); // senza turno nessun avviso

// Cambio turno: Anna e Carla chiedono un cambio con il turno di Bruno del 20; Bruno lo toglie. Le due proposte decadono
// (tolte dai turni) e tutte e due ricevono un avviso; quella con un altro turno resta.
for (const [g, t] of [['2030-05-10', { ...ANNA, cambio: { giorno: '2030-05-20', con: 'bruno', nome: BRUNO.nome } }],
  ['2030-05-11', { id: 'carla', nome: 'Carla Verdi', cambio: { giorno: '2030-05-20', con: 'bruno', nome: BRUNO.nome } }],
  ['2030-05-12', { ...ANNA, cambio: { giorno: '2030-05-21', con: 'bruno', nome: BRUNO.nome } }]]) await db.doc(`turni/${g}`).set(t);
await db.doc('promemoria/carla').set({ id: 'carla', endpoint: 'https://push.prova/carla', p256dh: 'x', auth: 'y' });
await db.doc('persone/chiave-carla').set({ id: 'carla', nome: 'Carla Verdi' });
await db.doc('dispositivi/carla').set({ id: 'carla', segreto: 'chiave-carla' });
inviate.length = 0;
await attivita.run({ ...evento(BRUNO, null, 'bruno'), params: { giorno: '2030-05-20' } });
assert.deepEqual(inviate.map((i) => [i.endpoint, i.titolo]).sort(),
  [['https://push.prova/anna', 'Proposta di cambio decaduta'], ['https://push.prova/carla', 'Proposta di cambio decaduta']]);
assert.equal(inviate[0].testo, 'Bruno Bianchi non ha più il turno di lunedì 20 maggio: la tua proposta di cambio non vale più.');
assert.deepEqual((await db.doc('turni/2030-05-10').get()).data(), ANNA);
assert.equal((await db.doc('turni/2030-05-11').get()).data().cambio, undefined);
assert.equal((await db.doc('turni/2030-05-12').get()).data().cambio.giorno, '2030-05-21');

console.log('e2e funzioni: tutto ok');
