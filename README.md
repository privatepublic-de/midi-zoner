# midi-zoner

Play multiple MIDI devices, channels, and note ranges from a single MIDI input source — without opening a DAW.

My main motivation for building midi-zoner: I wanted to interact and perform with my MIDI gear without the hassle of starting a big, bloated DAW just to split my master keyboard across multiple destinations. And I didn't want to fiddle with tiny 16-character LCD screens to configure zones either.

This is an [Electron](https://www.electronjs.org/) application built with TypeScript and the Web MIDI API.

## Features

![midi-zoner](https://github.com/privatepublic-de/midi-zoner/wiki/images/scr/mz-full-dark.png)

- **Zones**: split your keyboard into zones, each with its own key range, output device and channel, octave, what passes (Thru), velocity, program change and a sustain pedal latch. Mute, solo and named devices per port and channel
- **Arpeggiator**: up/down/random/order and strum directions with velocity taper, 1–4 octaves, ratchet, chance, gate, hold with transpose, euclidean patterns
- **Step sequencer**: melodic (up to 256 steps) and drum mode (up to 12 lanes, 64 steps each, with a kit and a MIDI channel per lane for drum machines that play each track on its own channel); per-step velocity, length, gate, chance, conditions and ratchet; live recording, piano roll, transpose and adjust tools; beat marks in the arrangement's meter
- **Parameter locks**: per-step controller values, optionally sliding, Elektron style
- **Takes**: there is nothing to arm. Every run from Start to Stop is kept as a take of each zone you played. A zone keeps its last 16 takes, and scene files keep them too. You can browse them, play one along with you, edit its notes, quantize it or turn it into a sequence. You can also import a track of a MIDI file as a take
- **Looper**: one loop per zone and arrangement, each with its own length. Press **Loop** on a 1 and again on a later 1. A little late is fine. The loop plays at once, with the pick-up you played before it. From then on the button switches it on and off, and **Dub** adds to it. You can also turn a take, or some bars of it, into the loop with **Make loop**. The loop stays linked to its take, so you can slide it or move its edges later. Mute only affects what you play, so a loop keeps playing
- **Chords, bass and drums zones**: a zone can play chords, a bass line or drums (on your drum machine) to what you play in another zone. They follow you live. Chords and bass can also keep what they played as a loop. Styles and rhythms range from string pads to bossa and free jazz. They can answer your licks, and a sequence can hint the chords. Finish and Open end close a jam
- **Track view**: all zones on one timeline. You see what was played behind the playhead and what comes next ahead of it. Each zone's takes sit above its lane, and a notes editor opens the take or loop you pick
- **4 arrangements (A/B/C/D)**: snapshots of all zone settings, switched at the next bar, beat or 16th; each with its own meter (any n/4 or n/8 with grouping)
- **Quantized switching**: while playing, mute, solo and feature switches wait for the next bar, beat or 16th, or switch at once
- **CC controllers**: knobs (7-bit, 14-bit, 10-bit KORG logue, NRPN), buttons, selectors, note-to-CC; sections and pages; MIDI learn; a full-window editor
- **Device presets**: factory controller sets for KORG (minilogue xd, monologue, NTS-1 mkII, microKORG XL, volcas), Moog (Little Phatty, Minitaur), the Waldorf Streichfett and the Elektron Digitakt (not checked on the device yet); save and share your own
- **MPE**: pass an MPE keyboard such as the Seaboard through to an MPE synth, or merge it onto one channel with bend, slide and pressure. Takes and loops keep each note's expression, and the pedal and wheels too
- **Clock**: internal clock or external MIDI clock (uneven clocks are smoothed, and Start and Stop also work the clock's device), clock outputs per port, metronome (audio and MIDI) with count-in
- **Hardware control**: key switches (notes C-1 to G0) and Mackie Control for mutes, solos, sequencers, arrangements, transport and the looper (Rec)
- **Views**: cards, tracks, or a small floating mini view
- **Scenes**: auto-save, scene and zone files, undo/redo (20 steps)
- **Panic**: All Notes Off to all outputs

## Quick Start

```bash
# Prerequisites: Node.js (current LTS) and npm
git clone https://github.com/privatepublic-de/midi-zoner.git
cd midi-zoner
npm install
npm start
```

## Building

```bash
npm run build:ts         # Compile TypeScript only
npm run build:win        # Windows portable executable
npm run build:mac        # macOS DMG installer
npm run build:linux      # Linux AppImage
npm run build:all        # All platforms + macOS app
npm run pack:osx         # macOS .app without DMG (x64)
npm run pack:osx:arm     # macOS .app without DMG (arm64)
```

Built files are placed in the `dist/` directory.

## User Manual

The complete user manual is on the wiki: [midi-zoner User Manual](https://github.com/privatepublic-de/midi-zoner/wiki)

## Download

There are no pre-built downloads. Build midi-zoner from source as shown under [Quick Start](#quick-start). To make an app you can start without a terminal, use one of the commands under [Building](#building).

## License

ISC — Peter Witzel / [privatepublic.de](https://www.privatepublic.de)
