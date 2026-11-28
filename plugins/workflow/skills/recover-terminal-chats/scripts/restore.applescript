on run argv
    set workDir to item 1 of argv
    set terminalCommand to item 2 of argv
    set probeOnly to item 3 of argv is "probe"
    tell application "/Applications/Ghostty.app"
        set cfg to new surface configuration
        set initial working directory of cfg to workDir
        set command of cfg to terminalCommand
        set wait after command of cfg to not probeOnly
        if (count windows) is 0 then
            if probeOnly then return "no existing window"
            new window with configuration cfg
            activate
            return "opened first tab in new window"
        end if
        set targetWindow to front window
        new tab in targetWindow with configuration cfg
        activate
        return "opened tab"
    end tell
end run
