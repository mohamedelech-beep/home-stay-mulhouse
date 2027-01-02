// Faux Smoobu et faux Stripe : aucun appel réel.
import w from './worker.js'; import assert from 'node:assert/strict'; import {createHmac,createHash} from 'node:crypto';
const env0={SMOOBU_API_KEY:'k',SMOOBU_API_SECRET:'s',STRIPE_SECRET:'sk_test_x',STRIPE_PUBLIC:'pk_test_x',STRIPE_WEBHOOK:'whsec_x',SITE:'https://site/',ORIGINES:'https://site'};
let env,S,P,log,sess;const J=(o,s=200)=>new Response(JSON.stringify(o),{status:s});
const D=n=>new Date(Date.now()+n*864e5).toISOString().slice(0,10),X=D(20),Y=D(22);
globalThis.fetch=async(url,o={})=>{const u=new URL(url),m=o.method;
 if(u.host==='login.smoobu.com'){const h=o.headers,t=[m,u.pathname,u.search.slice(1),h['X-Timestamp'],h['X-Nonce'],createHash('sha256').update(o.body||'').digest('hex'),'k'].join('\n');
  assert.equal(h['X-Signature'],createHmac('sha256','s').update(t).digest('base64'),'signature Smoobu');
  if(u.pathname==='/api/rates'){const d={};for(let i=0;i<40;i++)d[D(i)]={price:82,min_length_of_stay:S.mini,available:S.pris.includes(D(i))?0:1};return J({data:{[u.searchParams.get('apartments[]')]:d}})}
  if(m==='GET'){if(u.searchParams.has('modifiedFrom'))assert.equal(u.searchParams.get('showCancellation'),'true');return J({bookings:S.resas,page_count:1})}
  log.push('smoobu '+m);if(m==='DELETE'){S.resas=[];return J({success:true})}
  if(S.panne){if(S.panne==='apres')S.resas.push({id:9,...JSON.parse(o.body)});return J({},500)}
  if(S.resas.length)return J({validation_messages:{error:'There exists already a reservation'}},400);
  S.resas.push({id:9,...JSON.parse(o.body)});return J({id:9})}
 const b=Object.fromEntries(new URLSearchParams(o.body||'')),c=u.pathname.slice(4);
 if(c==='checkout/sessions'){sess=b;const md={};for(const k in b){const r=/^payment_intent_data\[metadata\]\[(\w+)\]$/.exec(k);if(r)md[r[1]]=b[k]}P={id:'pi_1',status:'requires_capture',metadata:md};return J({client_secret:'cs_secret'})}
 if(c.startsWith('checkout/sessions/'))return J({status:'complete',payment_intent:P});
 if(c==='refunds'){assert.match(o.headers['Idempotency-Key'],/^rembourse-/);log.push('rembourse '+b.amount);P.latest_charge={amount_refunded:+b.amount};return J({id:'re'})}
 if(c.endsWith('/capture')){log.push('debit');if(S.cap){P.status=S.cap;return J({error:{code:'x'}},400)}P.status='succeeded';P.amount_received=+P.metadata.total;return J(P)}
 if(c.endsWith('/cancel')){log.push('libere');P.status='canceled';return J(P)}
 if(m==='POST'){for(const k in b)P.metadata[k.slice(9,-1)]=b[k]}return J(P)};
const raz=(l)=>{S={mini:1,pris:[],resas:[]};log=[];env={...env0,MODE:l?'reel':'test',STRIPE_SECRET:l?'sk_live_x':'sk_test_x'}};
const base={id:'3588352',x:X,y:Y,p:2,prenom:'A',nom:'B',email:'a@b.fr',tel:'+33612345678',heure:'18:00',langue:'it',vu:17302};
const post=(c,o='https://site')=>w.fetch(new Request('https://api/reserver',{method:'POST',headers:{Origin:o},body:JSON.stringify(c)}),env).then(async r=>[r.status,await r.json()]);
const hook=(bad,age=0)=>{const b=JSON.stringify({type:'checkout.session.completed',data:{object:{payment_intent:'pi_1'}}}),t=Math.floor(Date.now()/1000)-age;return w.fetch(new Request('https://api/stripe',{method:'POST',headers:{'Stripe-Signature':`t=${t},v1=${createHmac('sha256',bad||'whsec_x').update(t+'.'+b).digest('hex')}`},body:b}),env).then(r=>r.status)};
const etat=()=>w.fetch(new Request('https://api/etat?s=cs_test_abcdefghijkl',{headers:{Origin:'https://site'}}),env).then(r=>r.json());
const T=async(n,f)=>{await f();console.log('OK ',n)};console.error=()=>{};
await T('devis 164 + 9,02 et carte seulement autorisée',async()=>{raz();const r=await post(base);assert.equal(r[0],200);assert.equal(sess['line_items[0][price_data][unit_amount]'],'17302');assert.equal(sess['payment_intent_data[capture_method]'],'manual');assert.equal(sess.ui_mode,'embedded_page');assert(!/\d{4}-\d\d/.test(sess['line_items[0][price_data][product_data][name]']));console.log(sess['line_items[0][price_data][product_data][name]']);assert(!Object.keys(sess).some(k=>k.startsWith('payment_method_types')))});
await T('mode test : débit test, rien dans Smoobu',async()=>{assert.equal(await hook(),200);assert.deepEqual(log,['debit']);assert.equal((await etat()).etat,'ok')});
await T('réel : réservation puis débit',async()=>{raz(1);await post(base);await hook();assert.deepEqual(log,['smoobu POST','debit']);assert.equal(S.resas[0].price,173.02);assert.equal(S.resas[0].arrivalTime,'18:00');assert.equal(S.resas[0].phone,'+33612345678')});
await T('rappel en double : une seule réservation, un seul débit',async()=>{await hook();assert.deepEqual(log,['smoobu POST','debit'])});
await T('dates prises entre-temps : carte libérée, aucun débit',async()=>{raz(1);await post(base);S.resas=[{id:1,notice:'Airbnb'}];await hook();assert.deepEqual(log,['smoobu POST','libere']);assert.equal((await etat()).etat,'refus')});
await T('panne Smoobu : pas de débit, Stripe rappelle, puis OK',async()=>{raz(1);await post(base);S.panne='oui';assert.equal(await hook(),502);assert.deepEqual(log,['smoobu POST']);S.panne=0;await hook();assert.deepEqual(log.slice(1),['smoobu POST','debit'])});
await T('réponse perdue après création : pas de doublon',async()=>{raz(1);await post(base);S.panne='apres';await hook();S.panne=0;await hook();assert.deepEqual(log,['smoobu POST','debit']);assert.equal(S.resas.length,1)});
await T('autorisation expirée : dates rendues',async()=>{raz(1);await post(base);S.cap='canceled';assert.equal(await hook(),200);assert.deepEqual(log,['smoobu POST','debit','smoobu DELETE'])});
await T('refus : nuit prise, minimum, prix modifié, données fausses',async()=>{raz();S.pris=[D(21)];assert.equal((await post(base))[1].erreur,'dates');raz();S.mini=3;assert.deepEqual((await post(base))[1],{erreur:'mini',mini:3});raz();assert.deepEqual((await post({...base,vu:100}))[1],{erreur:'prix',total:17302});
 for(const c of[{x:'2027-02-31'},{x:Y,y:X},{x:D(-3)},{p:5},{p:1.5},{id:'1'},{id:'constructor'},{y:D(300)}])assert.equal((await post({...base,...c}))[1].erreur,'demande',JSON.stringify(c));for(const c of[{email:'x'},{email:'a@b'},{email:'a..b@c.fr'},{email:'a@b..fr'},{email:'a b@c.fr'},{email:'a@-b.fr'},{nom:' '},{tel:'12'},{tel:'0612345678'},{tel:'+33 6'},{heure:''},{heure:'09:00'}])assert.equal((await post({...base,...c}))[1].erreur,'coordonnees')});
await T('options : prix, lignes Stripe, note Smoobu',async()=>{raz(1);const o={...base,options:['ani','tot','tard','bag','pirate'],heure:'14:00',vu:24302};assert.equal((await post({...o,vu:17302}))[1].total,24302);assert.equal((await post(o))[0],200);
 assert.equal(sess['line_items[0][price_data][unit_amount]'],'17302');assert.equal(sess['line_items[1][price_data][unit_amount]'],'2000');assert.equal(sess['line_items[4][price_data][product_data][name]'],'Animale');assert(!sess['line_items[5][quantity]']);
 await hook();assert.equal(S.resas[0].price,243.02);assert.equal(S.resas[0].arrivalTime,'14:00');assert.match(S.resas[0].notice,/OPTIONS PAYÉES : Arrivée anticipée, dès 13 h ; Départ.*; Animal\. Dont.*pi_1$/);assert.deepEqual((await etat()).options,['tot','tard','bag','ani'])});
await T('options : refusées si la veille ou le soir du départ est pris, heure cohérente',async()=>{raz();S.pris=[D(19)];assert.equal((await post({...base,options:['tot'],heure:'14:00',vu:19302}))[1].erreur,'options');assert.equal((await post(base))[0],200);raz();S.pris=[Y];assert.equal((await post({...base,options:['tard'],vu:19302}))[1].erreur,'options');
 for(const c of[{heure:'14:00'},{options:['tot'],heure:'18:00'}])assert.equal((await post({...base,...c}))[1].erreur,'coordonnees');assert.equal((await post({...base,options:'tot'}))[0],200)});
await T('non remboursable : -10 %, refusé à 5 jours ou moins, taxe seule rendue',async()=>{raz(1);const o={...base,tarif:'nr',vu:15572};
 assert.equal((await post({...o,vu:17302}))[1].total,15572);assert.equal((await post(o))[0],200);assert.match(sess['line_items[0][price_data][product_data][name]'],/non rimborsabile/);await hook();assert.equal(S.resas[0].price,155.72);assert.match(S.resas[0].notice,/TARIF NON REMBOURSABLE.*pi_1$/);assert.equal((await etat()).tarif,'nr');
 log=[];Object.assign(S.resas[0],{type:'cancellation',arrival:X,modifiedAt:D(0)+' 12:00'});await w.scheduled({},env);assert.deepEqual(log,['rembourse 812']);
 raz();assert.equal((await post({...o,x:D(5),y:D(7)}))[1].erreur,'demande');assert.equal((await post({...o,x:D(6),y:D(8)}))[0],200)});
await T('ajustement -5 % : 82 devient 78, arrondi à l\'euro',async()=>{raz();env.AJUSTEMENT='-5';assert.equal((await post(base))[1].total,16458);assert.equal((await post({...base,vu:16458}))[0],200);assert.equal((await post({...base,tarif:'nr',vu:1}))[1].total,14812)});
const cron=()=>w.scheduled({},env),annule=async(arr,modif,message)=>{raz(1);await post({...base,message});await hook();log=[];Object.assign(S.resas[0],{type:'cancellation',arrival:arr,modifiedAt:modif||D(0)+' 12:00'});await cron();await cron();return log};
await T('annulation : tout rendu à 5 jours et plus, une seule fois',async()=>{assert.deepEqual(await annule(D(5)),['rembourse 17302']);assert.deepEqual(await annule(D(20)),['rembourse 17302'])});
await T('annulation à moins de 5 jours : taxe seulement',async()=>{assert.deepEqual(await annule(D(4)),['rembourse 902']);assert.deepEqual(await annule(D(0)),['rembourse 902'])});
await T('détection tardive : date de Smoobu retenue',async()=>{assert.deepEqual(await annule(D(4),D(-2)+' 09:00'),['rembourse 17302'])});
await T('pas de remboursement : déjà fait, non annulée, déplacée, autre canal, note trafiquée',async()=>{
 const sans=async f=>{raz(1);await post(base);await hook();log=[];Object.assign(S.resas[0],{type:'cancellation',arrival:D(20)});f();await cron();assert.deepEqual(log,[])};
 await sans(()=>{P.latest_charge={amount_refunded:500}});await sans(()=>{S.resas[0].type='reservation'});await sans(()=>{S.resas.push({...S.resas[0],id:10,type:'reservation'})});
 await sans(()=>{S.resas[0].notice='Airbnb'});await sans(()=>{S.resas[0].id=77});await sans(()=>{env.MODE='test';env.STRIPE_SECRET='sk_test_x'});
 assert.deepEqual(await annule(D(9),0,'Paiement Stripe pi_999'),['rembourse 17302'])});
await T('essai : clé réelle refusée',async()=>{raz(1);env.MODE='test';assert.equal((await post(base))[0],502);assert.equal(await hook(),502);assert.deepEqual(log,[])});
await T('sécurité : autre site, fausse signature, vieille signature',async()=>{raz(1);assert.equal((await post(base,'https://pirate'))[0],403);await post(base);assert.equal(await hook('faux'),400);assert.equal(await hook(0,900),400);assert.deepEqual(log,[])});
