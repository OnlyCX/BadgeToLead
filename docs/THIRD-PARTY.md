# Third-party software

- Font: Schibsted Grotesk, SIL Open Font License 1.1, [license text](../web/public/licenses/schibsted-grotesk.txt), served with the app.
- npm packages: MIT, Apache-2.0, BSD, ISC, BlueOak and 0BSD. Their license texts are inside `node_modules`, also in the container image.
- sharp uses libvips (LGPL-3.0-or-later) as a separate, replaceable library.
- Optional: whisper.cpp (MIT) with the OpenAI Whisper "small" model (MIT), and ffmpeg from Debian (LGPL/GPL) as a separate program.
- Caddy (Apache-2.0) and Node.js (MIT) as container images.
