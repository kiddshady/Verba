'use strict';
/* Un ElevenLabs de mentira: lo justo de su API, y anota lo que le piden. */
const http = require('http');
const palabra = (text, start, end, speaker_id = 'a', logprob = -0.05) => ({ text, type: 'word', start, end, speaker_id, logprob });
const sp = { text: ' ', type: 'spacing', start: 0, end: 0 };
const PALABRAS = [palabra('Hola,', 0, 0.5), sp, palabra('Dr.', 0.6, 0.8), sp, palabra('Giai.', 0.9, 1.4), sp,
  palabra('Muchas', 2, 2.4, 'b'), sp, palabra('gracias.', 2.4, 3, 'b'), { text: '(risas)', type: 'audio_event', start: 3, end: 4 }];

module.exports = async function levantar() {
  const pedidos = [];
  const modo = { stt: 'ok', tts: 'ok', cortarEn: Infinity };
  const srv = http.createServer((req, res) => {
    const partes = [];
    req.on('data', (d) => partes.push(d));
    req.on('end', () => {
      const cuerpo = Buffer.concat(partes);
      pedidos.push({ url: req.url, clave: req.headers['xi-api-key'], cuerpo });
      const json = (cod, o) => { res.writeHead(cod, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (req.headers['xi-api-key'] === 'mala') return json(401, { detail: { status: 'invalid_api_key', message: 'Invalid API key' } });
      if (req.url.startsWith('/v2/voices')) return json(200, { voices: [{ voice_id: 'v1', name: 'Marta' }, { voice_id: 'v2', name: 'Bruno' }], has_more: false });
      if (req.url === '/v1/models') return json(200, [{ model_id: 'eleven_multilingual_v2', name: 'Multilingual v2', can_do_text_to_speech: true }, { model_id: 'eleven_flash_v2_5', name: 'Flash v2.5', can_do_text_to_speech: true }, { model_id: 'x', name: 'Otro', can_do_text_to_speech: false }]);
      if (req.url.startsWith('/v1/speech-to-text')) {
        if (modo.stt === 'mudo') return undefined;
        if (modo.stt === 'cuota') return json(401, { detail: { status: 'quota_exceeded', message: 'no credits' } });
        return json(200, { language_code: 'spa', words: PALABRAS, audio_duration_secs: 4 });
      }
      if (req.url.startsWith('/v1/text-to-speech/')) {
        const n = pedidos.filter((p) => p.url.startsWith('/v1/text-to-speech/')).length;
        if (n >= modo.cortarEn) return json(429, { detail: { status: 'too_many', message: 'x' } });
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        return res.end(Buffer.alloc(24000, 7));
      }
      return json(404, {});
    });
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  return { url: `http://127.0.0.1:${srv.address().port}`, pedidos, modo, cerrar: () => { srv.closeAllConnections(); srv.close(); } };
};
