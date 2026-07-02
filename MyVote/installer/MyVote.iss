#define MyAppName "MyVote"
#define MyAppPublisher "Evans Kwadwo Kyeremeh"
#define MyAppExeName "start-myvote-windows.cmd"
#define MyAppVersion GetEnv("MYVOTE_VERSION")
#if MyAppVersion == ""
#define MyAppVersion "1.0.0"
#endif
#define MyVoteSourceDir GetEnv("MYVOTE_STAGING_DIR")
#if MyVoteSourceDir == ""
#define MyVoteSourceDir "..\release\MyVote"
#endif
#define MyVoteDistDir GetEnv("MYVOTE_DIST_DIR")
#if MyVoteDistDir == ""
#define MyVoteDistDir "..\dist"
#endif

[Setup]
AppId={{60FA5D73-2F5C-4B83-A674-C4C49173E4A2}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppPublisher}
DefaultDirName={localappdata}\Programs\MyVote
DefaultGroupName=MyVote
DisableProgramGroupPage=yes
OutputDir={#MyVoteDistDir}
OutputBaseFilename=MyVote-Setup-{#MyAppVersion}
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
PrivilegesRequired=lowest
ArchitecturesAllowed=x64
ArchitecturesInstallIn64BitMode=x64
UninstallDisplayIcon={app}\public\icons\icon.svg

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; GroupDescription: "Additional shortcuts:"

[Files]
Source: "{#MyVoteSourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\MyVote"; Filename: "{app}\{#MyAppExeName}"; WorkingDir: "{app}"
Name: "{autodesktop}\MyVote"; Filename: "{app}\{#MyAppExeName}"; WorkingDir: "{app}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "Launch MyVote"; Flags: postinstall skipifsilent nowait
