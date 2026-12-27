# Trying pi-speech on a Mac or a Windows PC

Nobody has run it on a real one yet. It takes ten minutes, most of it a download of 1.1 GB. Nothing is installed: it is
one file and one folder, deleted at the end.

## 1. The file

They are in the plugin's `bin/` folder.

| Computer | File |
| --- | --- |
| Mac with Apple silicon (M1 or later) | `pi-speech-darwin-arm64` |
| Mac with Intel | `pi-speech-darwin-x64` |
| Windows PC | `pi-speech-windows-x64.exe` |
| Windows on ARM, also in a virtual machine on an Apple silicon Mac | `pi-speech-windows-arm64.exe` |

Not sure on Windows: `echo %PROCESSOR_ARCHITECTURE%` in a Command Prompt says `AMD64` or `ARM64`.

## 2. Run it

**Mac**, in Terminal, in the folder with the file (`F` is its name from the table):

```sh
F=pi-speech-darwin-arm64
chmod +x $F
./$F download --data speech-data
./$F check --data speech-data
./$F say --data speech-data --voice M2 --out hello.wav "Hello there. This is how I sound on your Mac."
afplay hello.wav
```

If macOS refuses to open it ("cannot be opened", or "Killed: 9"), note its exact words first. Then
`xattr -d com.apple.quarantine $F` and again: a file that came by browser or AirDrop is held back because it has no
Apple developer's signature.

**Windows**, in PowerShell, in the folder with the file:

```powershell
$F = ".\pi-speech-windows-x64.exe"
& $F download --data speech-data
& $F check --data speech-data
& $F say --data speech-data --voice M2 --out hello.wav "Hello there. This is how I sound on Windows."
start hello.wav
```

If a blue window says Windows protected your PC: **More info**, then **Run anyway**, and note that it came.

Stop the download once with Ctrl+C and start it again: it should go on where it was.

## 3. Listen

- Does `hello.wav` sound clean: no clicks, no noise, no cut words?
- Try `--language de` with a German sentence, and your usual voice (F1 to F5, M1 to M5).

## 4. In Pi, if one runs on that computer

Install the plugin folder in that Pi. Global's Settings → Speech service → Where it runs → **On this machine**. It should
say Downloading, then Running, and the microphone appears beside Send. Talk to it, talk over an answer, say "stop". Then
quit Pi: no `pi-speech` may be left in Activity Monitor or Task Manager.

## 5. Send back

- everything `check` printed (it names the system and says how fast it was);
- the model of the computer, and whether Windows ran in a virtual machine;
- every warning macOS or Windows showed, in its words or as a picture;
- how it sounded, and `hello.wav` if something was wrong.

Then delete the file and `speech-data`.
