# Pro7 Chord Companion

A lightweight, offline-first desktop app for **Windows and macOS** that lets you add, edit, move, and transpose native MultiTracks-style **Stage Display chords** directly inside ProPresenter 7 `.pro` binary files — without altering your lyrics or audience slide formatting.

![Pro7 Chord Companion main editor with an edit in progress](docs/screenshot-main.png)

## What It Does

- **Library Browser:** Auto-detects `~/Documents/ProPresenter/Libraries` or opens any folder via the native **Browse** picker, skipping `_ChordEditorBackups`.
- **Interactive Chord Editing:** Click any letter in the Live Preview to open an inline chord popover (`Set` / `Del` / `Esc`), drag diatonic or custom chord pills onto any character slot (or straight into the ChordPro editor with `[Chord]` brackets auto-populated), and drag existing pills to reposition them across slides.
- **Key Control & Transposition:** Auto-detects a song's starting key, steps `-1` / `+1` semitone, selects any of the 12 keys with proper sharp/flat spelling (without corrupting qualities like `Add9` or `sus4`), and supports **Set Base** calibration without shifting existing chords.
- **ProPresenter Live Sync & Auto-Detect:** Polls ProPresenter's local REST API for connection status, **Sync Focused Song**, and a live **ON AIR** warning badge. Built-in **Auto-Detect** locates ProPresenter via local process ports, mDNS/Bonjour LAN discovery, and common ports, and remembers your host, port, and library folder.
- **Safe Save & Restart:** Validates lyric integrity and protobuf encoding *before* gracefully closing ProPresenter, creates a timestamped `.pro.bak` copy inside `_ChordEditorBackups/`, writes the updated `.pro` file, and relaunches ProPresenter.
- **100% Offline Ready:** All styles and protobuf schemas are bundled locally — no internet connection required on booth machines.

## Downloads

Pre-built standalone installers for Windows (`.exe` portable + NSIS setup) and macOS (universal `.dmg` for Apple Silicon & Intel) are published on the [Releases](https://github.com/techtwa/pro7-chord-companion/releases) page.

## Development

```bash
npm install
npm test
npm start
```

> On Windows PowerShell with default execution policy, use `npm.cmd` instead of `npm`.

## License & Disclaimer

Licensed under the [MIT License](LICENSE).

**No Affiliation:** Pro7 Chord Companion is an independent, unofficial open-source project and is not affiliated with, endorsed by, sponsored by, or officially connected with ProPresenter, Renewed Vision, LLC, or any of its parent or affiliated companies (nor with MultiTracks.com / MultiTracks LLC).
