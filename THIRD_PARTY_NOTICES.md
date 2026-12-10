# Third-party UI & Library Notices

NAS File Center bundles the following libraries locally in the frontend package and runtime image so the web interface works on an offline/LAN NAS without any runtime CDN access.

- **Manrope** is distributed under the SIL Open Font License 1.1. [License](frontend/public/licenses/Manrope.txt)
- **React / React DOM** — MIT License — https://react.dev/
- **Ant Design (antd)** — MIT License — https://ant.design/
- **@ant-design/icons** — MIT License — https://github.com/ant-design/ant-design-icons
- **React Router** — MIT License — https://reactrouter.com/
- **TanStack Query** — MIT License — https://tanstack.com/query
- **Apache ECharts / echarts-for-react** — Apache License 2.0 / MIT — https://echarts.apache.org/
- **Day.js** — MIT License — https://day.js.org/
- **Motion** — MIT License — https://motion.dev/
- **Three.js** — MIT License — https://threejs.org/
- **Argon2 / argon2-cffi** — MIT / Apache 2.0 — https://github.com/hynek/argon2-cffi
- **fclones** — MIT License — https://github.com/pkolaczk/fclones
- **cryptography (Python)** — Apache-2.0 / BSD licenses — https://cryptography.io/ (AES-256 CBC decryptor used only after explicit recovery authorization)
- **pypinyin** — MIT License — https://github.com/mozillazg/python-pinyin
- **libarchive** — BSD-style License — https://www.libarchive.org/ (Debian runtime package `libarchive13`; used to read 7z/RAR without unsafe extraction paths)

All bundled assets retain their respective licenses and are built into the final self-contained Docker container.

## GitHub Pages demo

The sample photographs in the public demo are distributed under the [Unsplash License](https://unsplash.com/license). The originals are [coast](https://images.unsplash.com/photo-1473116763249-2faaef81ccda) and [landscape](https://images.unsplash.com/photo-1500530855697-b586d89ba3ee).
