#Requires AutoHotkey v2.0
#SingleInstance Force
Persistent

; Start/stop the Filen + Beeper gateway (dist\online.js, which owns the ngrok tunnel) and watch its log.
; Closing the window (X) or tray Exit stops the gateway and ngrok too. "Hide to tray" keeps everything running.

Root := A_ScriptDir
CfgDir := EnvGet("APPDATA") "\filen-mcp"
LogFile := CfgDir "\gateway.log"
GatewayPort := 8788
BeeperPort := 23373
LogLines := 400
LogRows := 20
LastLog := ""
LogOpen := true

; Dark palette
BgColor := "1E1E1E"
PanelColor := "2B2B2B"
TextColor := "E6E6E6"
OkColor := "3FB950"
BadColor := "F85149"
WarnColor := "D29922"

ReadCfg(name) {
    try {
        return Trim(FileRead(CfgDir "\" name), " `t`r`n")
    } catch {
        return ""
    }
}

; PIDs of processes selected by `where` (a WQL condition) whose command line matches `pattern`.
Procs(where, pattern) {
    pids := []
    for p in ComObjGet("winmgmts:").ExecQuery("SELECT ProcessId, CommandLine FROM Win32_Process WHERE " where) {
        cmd := p.CommandLine
        if (cmd != "" && RegExMatch(cmd, pattern))
            pids.Push(p.ProcessId)
    }
    return pids
}

GatewayPids() => Procs("Name='node.exe' OR Name='vp.exe'", "i)dist[\\/]online\.js")
NgrokPids() => Procs("Name='ngrok.exe'", "\s" GatewayPort "(\s|$)")

; Any HTTP answer (even 401/404) means something is listening.
PortOpen(port) {
    try {
        req := ComObject("WinHttp.WinHttpRequest.5.1")
        req.SetTimeouts(300, 300, 300, 500)
        req.Open("GET", "http://127.0.0.1:" port "/")
        req.Send()
        return true
    } catch {
        return false
    }
}

BaseUrl() {
    domain := RegExReplace(ReadCfg("ngrok-domain.txt"), "i)^https?://")
    secret := ReadCfg("online-secret.txt")
    return (domain = "" || secret = "") ? "" : "https://" domain "/" secret "/mcp"
}

; Dark mode for context menus (SetPreferredAppMode / FlushMenuThemes in uxtheme).
uxtheme := DllCall("LoadLibrary", "Str", "uxtheme", "Ptr")
DllCall(DllCall("GetProcAddress", "Ptr", uxtheme, "Ptr", 135, "Ptr"), "Int", 2)
DllCall(DllCall("GetProcAddress", "Ptr", uxtheme, "Ptr", 136, "Ptr"))

DarkTheme(ctrl) => DllCall("uxtheme\SetWindowTheme", "Ptr", ctrl.Hwnd, "Str", "DarkMode_Explorer", "Ptr", 0)

G := Gui(, "Filen + Beeper gateway")
G.BackColor := BgColor
G.SetFont("s10 c" TextColor, "Segoe UI")
G.MarginX := 14
G.MarginY := 12
DllCall("dwmapi\DwmSetWindowAttribute", "Ptr", G.Hwnd, "Int", 20, "Int*", 1, "Int", 4) ; dark title bar

G.Add("Text", "w120", "Gateway")
StGateway := G.Add("Text", "x+10 w300")
G.Add("Text", "xm w120", "ngrok tunnel")
StNgrok := G.Add("Text", "x+10 w300")
G.Add("Text", "xm w120", "Beeper Desktop")
StBeeper := G.Add("Text", "x+10 w300")
ChkWrite := G.Add("Checkbox", "xm y+14 -Theme Checked", "Allow Filen writes (create / move / copy / trash; never permanent delete)")
BtnStart := G.Add("Button", "xm y+10 w100", "Start")
BtnStop := G.Add("Button", "x+8 w100", "Stop")
BtnCopyFilen := G.Add("Button", "x+24 w130", "Copy Filen URL")
BtnCopyBeeper := G.Add("Button", "x+8 w130", "Copy Beeper URL")
BtnCopyGemini := G.Add("Button", "x+8 w130", "Copy Gemini URL")
BtnTray := G.Add("Button", "x+24 w120", "Hide to tray")
LogHeader := G.Add("Text", "xm y+14", "▼  Log")
LogEdit := G.Add("Edit", "xm w760 r" LogRows " ReadOnly -Wrap +HScroll +VScroll -E0x200 +Border Background" PanelColor " c" TextColor)

for ctrl in [BtnStart, BtnStop, BtnCopyFilen, BtnCopyBeeper, BtnCopyGemini, BtnTray, LogEdit]
    DarkTheme(ctrl)

BtnStart.OnEvent("Click", StartAll)
BtnStop.OnEvent("Click", StopAll)
BtnCopyFilen.OnEvent("Click", (*) => CopyUrl("filen"))
BtnCopyBeeper.OnEvent("Click", (*) => CopyUrl("beeper"))
BtnCopyGemini.OnEvent("Click", (*) => CopyUrl("gemini"))
BtnTray.OnEvent("Click", (*) => G.Hide())
G.OnEvent("Close", (*) => ExitApp())
LogHeader.OnEvent("Click", ToggleLog)

SetStatus(ctrl, state, yes, no, noColor := BadColor) {
    ctrl.Text := state ? yes : no
    ctrl.SetFont("c" (state ? OkColor : noColor))
}

CopyUrl(which) {
    base := BaseUrl()
    if (base = "") {
        MsgBox("Missing ngrok-domain.txt or online-secret.txt in " CfgDir, "Gateway", "Icon!")
        return
    }
    A_Clipboard := base "/" which
    ToolTip("Copied " which " URL")
    SetTimer(() => ToolTip(), -1500)
}

StartAll(*) {
    if (GatewayPids().Length > 0)
        return
    if !FileExist(Root "\dist\online.js") {
        MsgBox("dist\online.js not found. Run `"npm run build`" in " Root, "Gateway", "Icon!")
        return
    }
    flags := ChkWrite.Value ? "" : " --read-only"
    Run(A_ComSpec ' /c node dist/online.js' flags ' > "' LogFile '" 2>&1', Root, "Hide")
    SetTimer(Refresh, -1500)
}

; /T takes ngrok down with its parent node; the second pass catches a stray ngrok.
KillGateway() {
    for pid in GatewayPids()
        RunWait("taskkill /PID " pid " /T /F", , "Hide")
    for pid in NgrokPids()
        RunWait("taskkill /PID " pid " /T /F", , "Hide")
}

StopAll(*) {
    KillGateway()
    Refresh()
}

; Runs on X / tray Exit. A reload or relaunch of this script (reason Reload/Single) leaves the gateway alone.
StopOnExit(reason, *) {
    if (reason = "Exit" || reason = "Menu" || reason = "Close") {
        G.Hide()
        KillGateway()
    }
}

; Click the "Log" header to hide/show the log; the window shrinks/grows to fit.
ToggleLog(*) {
    global LogOpen, LastLog
    LogOpen := !LogOpen
    LogHeader.Text := (LogOpen ? "▼" : "▶") "  Log"
    LogEdit.Visible := LogOpen
    G.Show("AutoSize")
    if LogOpen {
        LastLog := ""
        ShowLog()
    }
}

; Shows the tail of the log. Keeps the scroll position unless the view was already at the bottom.
ShowLog() {
    global LastLog
    if !LogOpen
        return
    try {
        lines := StrSplit(FileRead(LogFile), "`n", "`r")
    } catch {
        return
    }
    start := Max(1, lines.Length - LogLines + 1)
    txt := ""
    Loop lines.Length - start + 1
        txt .= lines[start + A_Index - 1] "`r`n"
    if (txt == LastLog)
        return
    first := SendMessage(0xCE, 0, 0, LogEdit.Hwnd) ; EM_GETFIRSTVISIBLELINE
    total := SendMessage(0xBA, 0, 0, LogEdit.Hwnd) ; EM_GETLINECOUNT
    atBottom := (LastLog == "" || first + LogRows >= total - 1)
    LastLog := txt
    LogEdit.Value := txt
    if atBottom
        SendMessage(0x115, 7, 0, LogEdit.Hwnd) ; WM_VSCROLL, SB_BOTTOM
    else
        SendMessage(0xB6, 0, first, LogEdit.Hwnd) ; EM_LINESCROLL
}

Refresh(*) {
    gw := GatewayPids().Length > 0
    ng := NgrokPids().Length > 0
    SetStatus(StGateway, gw, "Running", "Stopped")
    SetStatus(StNgrok, ng, "Up", "Down")
    SetStatus(StBeeper, PortOpen(BeeperPort), "Reachable", "Not running (Beeper route will fail)", WarnColor)
    BtnStart.Enabled := !gw
    BtnStop.Enabled := gw || ng
    ChkWrite.Enabled := !gw
    BtnCopyBeeper.Enabled := ReadCfg("beeper-token.txt") != ""
    BtnCopyGemini.Enabled := ReadCfg("gemini-key.txt") != ""
    ShowLog()
}

OnExit(StopOnExit)
A_IconTip := "Filen + Beeper gateway"
A_TrayMenu.Add("Show", (*) => G.Show())
A_TrayMenu.Default := "Show"
A_TrayMenu.ClickCount := 1 ; single click on the tray icon shows the window
Refresh()
SetTimer(Refresh, 2000)
G.Show()
