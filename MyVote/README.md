# MyVote

Local LAN electronic voting system for OWBRHE election headquarters.

## Start

On this Mac, double-click `start-mac.command`, or run:

```sh
/Users/macbook/Documents/MyVote/start-mac.command
```

The server prints a local URL and any LAN URLs. During elections, connect the host computer and all voter devices to the same Wi-Fi/LAN, then open the host computer's LAN URL on each voter device.

Default E.C. login:

- Admin ID: `EC-ADMIN`
- Password: `ChangeMe@2026`

## Notes

- The live database is stored at `data/myvote-database.json`.
- On Windows installations, the live database is stored at `%LOCALAPPDATA%\MyVote\data`.
- The E.C. dashboard can download the complete database as JSON.
- The app has no internet dependencies during elections.
- PWA files are included through `manifest.webmanifest` and `service-worker.js`. Full install support on phones may require serving from `localhost` or a trusted HTTPS LAN address, but voting works over the local LAN without internet access.

## How to Build the Windows Installer

### Build with GitHub Actions

1. Open the `MyVote` folder.
2. Upload the contents of the `MyVote` folder to a GitHub repository. The `.github` folder must be at the top level of the repository.
3. On GitHub, open the repository.
4. Click the `Actions` tab.
5. Click `Build Windows Installer`.
6. Click `Run workflow`.
7. Wait until the workflow finishes with a green check mark.
8. Open the finished workflow run.
9. Download the artifact named `MyVote-Windows-Installer`.
10. Unzip the downloaded artifact.
11. Run the `MyVote-Setup-...exe` file on the Windows host computer.

The GitHub Actions workflow uses a Windows runner. It installs Node.js, npm dependencies, Python, PyInstaller, and Inno Setup. PyInstaller builds `server.py` into `MyVoteServer.exe`, then Inno Setup packages MyVote as a downloadable Windows installer artifact.

### Build Manually on Windows

Install these first:

- Node.js 20 or newer
- Inno Setup 6
- Python 3.12 or newer
- PyInstaller: run `python -m pip install pyinstaller` if it is not already installed

Open PowerShell in the `MyVote` folder and run this exact command:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\build-windows-installer.ps1
```

When the command finishes, the installer will be in the `dist` folder.
