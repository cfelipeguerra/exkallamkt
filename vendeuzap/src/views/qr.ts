import type { Client } from '../types.js';
import { formatPhone } from './contacts.js';
import { html, raw, type Raw } from './html.js';

/** Painel de conexão do WhatsApp: QR Code que se renova sozinho e código de pareamento (usado no painel e na página pública). */
export const QR_SCRIPT = `(function(){var box=document.querySelector('[data-qr]');if(!box)return;var url=box.getAttribute('data-qr');
var img=box.querySelector('img'),wait=box.querySelector('.qr-wait'),pc=box.querySelector('.pair-code'),stopped=false;
function show(d){if(d.state==='open'){stopped=true;location.href=location.pathname+'?msg='+encodeURIComponent('WhatsApp conectado! Envie uma mensagem de teste para o número do cliente.');return}
if(d.error){wait.textContent='Não foi possível falar com o WhatsApp Manager: '+d.error;wait.hidden=false;return}
if(d.base64){img.src=d.base64;img.hidden=false;wait.hidden=true}
if(d.pairingCode&&pc){pc.textContent=d.pairingCode.replace(/(.{4})(.{4})/,'$1-$2');pc.hidden=false}}
function poll(q){fetch(url+(q||''),{credentials:'same-origin'}).then(function(r){return r.json()}).then(show).catch(function(){})}
poll();setInterval(function(){if(!stopped)poll()},5000);
var f=box.querySelector('form.pair');if(f)f.addEventListener('submit',function(e){e.preventDefault();var b=f.querySelector('button'),n=f.querySelector('input').value;
b.disabled=true;b.textContent='Gerando… (até 15 s)';pc.hidden=true;
fetch(url.replace(/status$/,'pair'),{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:'number='+encodeURIComponent(n)})
.then(function(r){return r.json()}).then(function(d){b.disabled=false;b.textContent='Gerar novo código';if(d.error&&!d.pairingCode){wait.hidden=false;wait.textContent=d.error}show(d)})
.catch(function(){b.disabled=false;b.textContent='Gerar código'})});})();`;

export function qrPanel(c: Client, statusUrl: string, opts: { pairOpen?: boolean; who?: string } = {}): Raw {
  return html`<div class="qr" data-qr="${statusUrl}">
    <div class="qr-box"><img alt="QR Code para conectar o WhatsApp" hidden><span class="qr-wait muted small">Gerando QR Code…</span></div>
    <div>
      <ol class="qr-steps">
        <li>No celular ${opts.who ?? 'do cliente'}, abra o <b>WhatsApp</b>.</li>
        <li>Toque em <b>⋮</b> (Android) ou <b>Configurações</b> (iPhone) › <b>Aparelhos conectados</b> › <b>Conectar um aparelho</b>.</li>
        <li>Aponte a câmera para o QR Code da tela.</li>
      </ol>
      <p class="help">O código se renova sozinho. Quando a conexão for feita, esta página atualiza automaticamente.</p>
      <details class="more" ${opts.pairOpen ? raw('open') : ''}><summary>Conectar com um código no lugar do QR Code</summary>
        <form class="row pair" style="margin-top:10px"><input name="number" inputmode="tel" value="${formatPhone(c.whatsapp_number)}" style="max-width:220px" aria-label="Número do WhatsApp"><button class="ghost sm">Gerar código</button></form>
        <p class="pair-code" hidden></p>
        <p class="help">No celular: Aparelhos conectados › Conectar um aparelho › <b>Conectar com número de telefone</b>, e digite o código. O código muda a cada poucos segundos; use sempre o que estiver aparecendo aqui. Se não funcionar, tente o número sem o 9 depois do DDD (algumas contas antigas são registradas assim).</p>
      </details>
    </div>
  </div><script>${raw(QR_SCRIPT)}</script>`;
}
