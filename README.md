# Verba

Transcribe audios en tu propia máquina con [Whisper](https://github.com/openai/whisper).
El audio se lee de donde está y el modelo corre en tu GPU: nada sale de la PC,
salvo que elijas ElevenLabs para un audio o un texto en particular.
También hace el camino inverso: le das un texto y lo lee en voz alta.

Es una app de escritorio para Windows, hecha con Electron sobre la plantilla Opal.

## Qué hace

- **Cola.** Agregás audios con el botón o soltándolos sobre la ventana (también una
  carpeta entera). Se transcriben de a uno y la cola sigue aunque cambies de vista
  o cierres y vuelvas a abrir.
- **Biblioteca.** Las transcripciones listas, por grupo, con su duración y su
  calidad: cuánto del tiempo el modelo estuvo seguro de lo que escribía y cuántas
  veces se quedó repitiendo.
- **Lectura.** El texto en párrafos de alrededor de un minuto (el largo se
  elige en Ajustes), cada uno con su tiempo. Un clic en un párrafo lleva el audio ahí, y el texto sigue al audio
  mientras suena. Los tramos de confianza baja van avisados, y lo que Whisper
  inventa en los silencios («Gracias.») va tachado y no sale al exportar. Se
  decide por el sonido: un «gracias» que alguien dijo de verdad se queda.
- **Buscar en el texto.** Un campo arriba de la lectura, o Ctrl+F. No distingue
  acentos ni mayúsculas, cuenta lo que encontró y se recorre con Enter y
  Shift+Enter.
- **Grupos.** Un grupo junta los audios que comparten vocabulario: un tema, un
  podcast, un cliente, una materia. Los creás vos, con el nombre que quieras, y
  se pueden renombrar o quitar. Un audio también puede ir sin grupo.
- **Correcciones por grupo.** Seleccionás una palabra mal escrita, ponés cómo
  va, y queda en el vocabulario de ese grupo: se aplica a todos sus audios. El
  texto original se guarda como salió; las correcciones se aplican al mostrar
  y al exportar, así que sacar una devuelve el original.
- **Términos.** Una lista de nombres y palabras técnicas por grupo que se le
  pasa al modelo antes de empezar, para que los escriba bien en todo el audio.
- **Volver a transcribir.** Con otros términos o con el otro motor. La
  transcripción anterior queda guardada hasta que la nueva esté lista.
- **Scribe, si querés.** Al agregar un audio podés mandarlo a Scribe, de
  ElevenLabs, en vez de a Whisper. Separa quién habla y a cada voz se le pone
  nombre. Se cobra de tu cuenta, y Verba dice cuánto antes de empezar.
- **Voz.** Pegás un texto, abrís un archivo o elegís una transcripción, y Verba
  lo lee: en tu PC, con Qwen3-TTS y la voz de un audio de muestra, o con las
  voces de ElevenLabs. Queda en una lista, con el texto siguiendo al audio, y se
  guarda como archivo de audio.
- **Exportar.** Markdown con tiempos, texto corrido, texto con tiempos y
  subtítulos `.srt`, al lado del audio.
- **Bandeja.** Cerrar la ventana no corta la cola: Verba queda en la bandeja
  del sistema, sigue transcribiendo y avisa cuando un audio termina. Para salir
  del todo, clic derecho en el ícono, «Salir». Se apaga en Ajustes → Ventana.

Lee `mp3`, `m4a`, `ogg`, `opus`, `wav`, `flac`, `aac`, `wma`, `mp4`, `mkv`, `webm`
y `mov`.

## Qué necesita

Verba no trae Whisper adentro: usa el Python que ya tengas.

- **Windows 10 u 11.**
- **Python** con `openai-whisper` y `torch`. Con una GPU NVIDIA, el `torch` con
  CUDA; sin GPU anda en CPU, bastante más lento (ahí conviene un modelo más
  chico, como `small`). Con GPU también se puede pedir que corra solo en CPU,
  en **Ajustes → Whisper → Dispositivo**.

  ```
  pip install openai-whisper
  ```

- **ffmpeg** en el `PATH` (Whisper lo usa para abrir los audios).

Si tu Python no es el `python` del `PATH`, se cambia en **Ajustes → Whisper**. El
modelo por defecto es `large-v3-turbo`; uno que no esté bajado, Whisper lo
descarga la primera vez que se usa.

Lo demás es opcional:

- **La voz local** necesita una GPU NVIDIA y un Python con `faster-qwen3-tts`
  (puede ser otro que el de Whisper), más un audio de unos segundos con la voz a
  imitar: la tuya, o la de alguien que te haya dado permiso. Se eligen en
  **Ajustes → Voz local**. Whisper y la voz se turnan la GPU.
- **ElevenLabs** necesita tu clave, en **Ajustes → ElevenLabs**. Se guarda cifrada
  con tu cuenta de Windows.

## Instalar

Bajá `Verba-Setup-<versión>.exe` de la
[página de releases](https://github.com/kiddshady/Verba/releases). El instalador
no está firmado, así que Windows puede mostrar el aviso de SmartScreen.

Desde la 0.2.0 la app se actualiza sola: busca una versión nueva al abrir y cada
cuatro horas, la baja en segundo plano y entra cuando salís de Verba (o al
tocar «Reiniciar» en el aviso). El estado
está en **Ajustes → Acerca de**.

Para armar el instalador vos:

```
npm install
npm run build        # deja dist/Verba-Setup-<versión>.exe
```

## Desarrollo

```
npm install
npm start            # la app
npm run dev          # con la consola de la interfaz en la terminal y la vista Piezas
npm test             # tokens, almacenamiento, formato, el texto y las colas (node pelado)
npm run smoke        # monta la app con datos propios y la recorre
npm run icon         # regenera el ícono y las marcas desde tools/marca.cjs
```

Las pruebas usan motores y un ElevenLabs de mentira (`test/falsos/`): no cargan
la GPU ni gastan créditos. El humo no toca tus datos ni muestra una ventana. Con `--capturas <carpeta>` deja
un PNG de cada vista, y con `VERBA_HUMO_AUDIO=<audio>` además transcribe ese
audio con Whisper de verdad.

## Cómo está armada

```
main.cjs               La ventana y el arranque.
preload.cjs            La única puerta entre la interfaz y el sistema.
motor/verba_motor.py   Un proceso de Python que carga Whisper una vez y habla
                       JSON por líneas. Se apaga solo cuando la cola lleva un
                       rato vacía, para soltar la memoria de la GPU.
motor/voz_motor.py     Lo mismo para la voz local, con Qwen3-TTS.
src/
  motor.cjs            La cola, las transcripciones en disco y los vocabularios.
  voz.cjs              La cola de lecturas en voz alta y sus audios.
  lectura.cjs          Limpia un texto y lo corta en tramos para leer. Puro.
  eleven.cjs           Scribe y las voces de ElevenLabs.
  llave.cjs            La clave de ElevenLabs, cifrada.
  audio.cjs            ffmpeg y ffprobe: duraciones, onda y conversiones.
  placa.cjs            De quién es la GPU en cada momento.
  actualizador.cjs     Las actualizaciones, sobre los releases de GitHub.
  texto.cjs            Calidad, párrafos, correcciones y formatos de salida.
                       Puro: no toca el disco ni Electron.
  ipc.cjs              Lo que la interfaz puede pedir.
  store.cjs            JSON atómico: ajustes, documentos, colecciones.
renderer/
  js/app.js            Las vistas, el reproductor y el panel de correcciones.
  js/voz.js            La vista Voz, las lecturas y lo de ElevenLabs que se ve.
  css/verba.css        Lo propio de la app (prefijo vb-); el resto es Opal.
```

Los datos son archivos JSON legibles: en desarrollo, en `data/`; instalada, en
la carpeta de datos de la app. Cada transcripción es un archivo con los
segmentos tal como salieron del modelo. Los audios que transcribís no se copian;
los de las lecturas en voz alta se guardan ahí mismo.

La referencia del sistema de diseño está en [docs/sistema.md](docs/sistema.md).

## Licencia

MIT. Los componentes de terceros están en [NOTICE](NOTICE).
