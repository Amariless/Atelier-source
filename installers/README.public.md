<p align="center">
  <img src="docs/icon.png" width="96" alt="Atelier icon">
</p>

<h1 align="center">Atelier</h1>

<p align="center">
  A creative toolbox for your desktop: music, pre-production, focus timers, phone sync and system tools in one window.
</p>

<p align="center">
  <a href="https://github.com/Amariless/Atelier-releases/releases/download/v{{VERSION}}/Atelier_{{VERSION}}_x64-setup.exe"><img src="https://img.shields.io/badge/Windows-Installer_.exe-17161c?style=for-the-badge&labelColor=d9822b&logo=data:image/svg%2bxml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI+PHBhdGggZmlsbD0id2hpdGUiIGQ9Ik0wIDMuNCA5LjggMnY5LjRIMHpNMTEgMS44IDI0IDB2MTEuM0gxMXpNMCAxMi42aDkuOFYyMkwwIDIwLjZ6TTExIDEyLjZoMTNWMjRsLTEzLTEuOHoiLz48L3N2Zz4=" alt="Download for Windows"></a>
  <a href="https://github.com/Amariless/Atelier-releases/releases/download/v{{VERSION}}/Atelier_{{VERSION}}_amd64.AppImage"><img src="https://img.shields.io/badge/Linux-AppImage-17161c?style=for-the-badge&labelColor=d9822b&logo=linux&logoColor=white" alt="Download for Linux"></a>
  <!-- mac -->
  <a href="https://github.com/Amariless/Atelier-releases/releases/download/v{{VERSION}}/Atelier_{{VERSION}}_universal.dmg"><img src="https://img.shields.io/badge/macOS-untested_.dmg-17161c?style=for-the-badge&labelColor=6b6b73&logo=apple&logoColor=white" alt="Download for macOS (untested)"></a>
  <!-- /mac -->
</p>

<p align="center">
  <img src="docs/screenshot.png" width="820" alt="Atelier showing the Scene Generator">
</p>

## What it is

Atelier gathers the small tools I use every day for audiovisual projects and for my computer, so they live in one place instead of a dozen apps and websites. Each tool has its own tab in the sidebar, and the ones that work in the background keep running while you use the others.

## The tools

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>Music</h3>
      <p>Download songs from YouTube, SoundCloud and many other sites as MP3, with cover, artist and title already filled in. Smart search compares several sources and picks the best quality. Listen to a song before you download it, and fix a bad download by replacing it with a better version.</p>
      <p>It also suggests new songs based on the music you already have, and you can hide the ones you don't want to see again. It needs <code>ffmpeg</code> installed.</p>
    </td>
    <td width="50%" valign="top">
      <h3>Metadata Editor</h3>
      <p>Point it at a folder of MP3s named <code>Artist - Title</code> and it fills in the rest by itself: album, year, genre, cover and lyrics, looked up on iTunes, Deezer, MusicBrainz and LRCLIB.</p>
      <p>Songs that are already complete are skipped, so running it again on a big folder is quick. You can also edit any song by hand, rename files and spot fake high-quality files: it analyzes the audio to show the real quality behind the bitrate.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>Pre-production</h3>
      <p>Plan a game, a film or any creative project: design document, script, screenplay, sound design and storyboard, all in one place.</p>
    </td>
    <td width="50%" valign="top">
      <h3>Scene Generator</h3>
      <p>Stuck for ideas? Generate 3D scene prompts that combine a setting, a state and an atmosphere, and save the ones you like.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>Clock</h3>
      <p>Pomodoro timer, stopwatch, countdown timer, clock and weather for your city, in one tool that keeps running in the background.</p>
    </td>
    <td width="50%" valign="top">
      <h3>Sync</h3>
      <p>Keep folders in sync between your computer, your phone and other devices with Syncthing, managed entirely from Atelier. Add devices with a QR code, pause folders and resolve conflicts without leaving the app. It can also find duplicate files in your synced folders.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>KDE Connect</h3>
      <p>Uses the KDE Connect of your computer (and offers to install it) to see your phone's notifications, share the clipboard, send files and text, send SMS and ring it when you can't find it.</p>
    </td>
    <td width="50%" valign="top">
      <h3>System</h3>
      <p>A resource monitor and task manager, screen brightness, keeping the screen awake and scheduled shutdown.</p>
      <p>Take screenshots straight to the clipboard with your own shortcut, pick colors from the screen, manage startup apps, uninstall programs along with their leftovers and clean temporary files.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>Settings</h3>
      <p>Themes and appearance for the whole app, your own icon for each tool, and whether Atelier starts with your computer, in front or quietly in the background.</p>
    </td>
    <td width="50%" valign="top"></td>
  </tr>
</table>

Some system tools depend on the operating system: driver updates and color filters are only available on Windows, and macOS has no brightness control. The interface is in Spanish for now.

## Install

### Windows 10 or 11 (64-bit)

Paste this into PowerShell. It needs no admin rights, checks the download and updates Atelier if you run it again.

```powershell
irm https://raw.githubusercontent.com/Amariless/Atelier-releases/main/install.ps1 | iex
```

Or download the [installer](https://github.com/Amariless/Atelier-releases/releases/download/v{{VERSION}}/Atelier_{{VERSION}}_x64-setup.exe). If SmartScreen shows up, choose *More info → Run anyway*: the installer isn't signed with a paid certificate.

### Linux (64-bit)

Works on any distribution with glibc 2.35 or newer (Ubuntu 22.04, Debian 12, Fedora 36 and later). It needs no admin password, checks the download against its SHA-256 sum and adds Atelier to your applications menu. Run the same command again to update.

```sh
curl -fsSL https://raw.githubusercontent.com/Amariless/Atelier-releases/main/install.sh | sh
```

Or download the [AppImage](https://github.com/Amariless/Atelier-releases/releases/download/v{{VERSION}}/Atelier_{{VERSION}}_amd64.AppImage), make it executable (`chmod +x`) and open it.

<!-- mac -->
### macOS 11 or newer (untested)

> **Warning:** the macOS build has never been run on a Mac. Expect bugs and missing features, and please report them.

```sh
curl -fsSL https://raw.githubusercontent.com/Amariless/Atelier-releases/main/install.sh | sh
```

You can also use the [.dmg](https://github.com/Amariless/Atelier-releases/releases/download/v{{VERSION}}/Atelier_{{VERSION}}_universal.dmg). It isn't notarized, so macOS blocks it the first time: allow it in *System Settings → Privacy & Security*.

- Music needs `ffmpeg` (`brew install ffmpeg`); text recognition needs `tesseract` (`brew install tesseract tesseract-lang`).
- Screenshots need the *Screen Recording* permission; uninstalling apps and scheduled shutdown need the *Automation* permission.
<!-- /mac -->
<!-- no-mac -->
There's no macOS download for this version.
<!-- /no-mac -->

To uninstall on Linux or macOS (your data is kept): `curl -fsSL https://raw.githubusercontent.com/Amariless/Atelier-releases/main/install.sh | sh -s -- --uninstall`

## Updates

Atelier checks for new versions by itself and shows the command that updates it. Where it can, it also installs the update for you. Updates are signed, so the app only accepts files published here.

The "Source code" links GitHub adds to every release are not the program; this repository only holds the installers. Older versions and release notes are on the [Releases](https://github.com/Amariless/Atelier-releases/releases) page.

## Feedback

Found a bug, have an idea or just want to say something? Each button opens a short form.

<p>
  <a href="https://github.com/Amariless/Atelier-releases/issues/new?template=bug.yml"><img src="https://img.shields.io/badge/Report_a_bug-d9822b?style=for-the-badge" alt="Report a bug"></a>
  <a href="https://github.com/Amariless/Atelier-releases/issues/new?template=idea.yml"><img src="https://img.shields.io/badge/Suggest_an_idea-d9822b?style=for-the-badge" alt="Suggest an idea"></a>
  <a href="https://github.com/Amariless/Atelier-releases/issues/new?template=comment.yml"><img src="https://img.shields.io/badge/Leave_a_comment-d9822b?style=for-the-badge" alt="Leave a comment"></a>
</p>

---

<sub>This repository only hosts the installers; the source code is private.</sub>
