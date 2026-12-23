@echo off
rem Builds the installer with administrator rights. Needed only when
rem "npm run dist" stops with "Cannot create symbolic link" (Windows without
rem Developer Mode), and then usually only once: the unpacked build tools stay
rem in a cache, and "npm run dist" works by itself afterwards.
rem
rem The administrator rights go to every tool the build runs. Developer Mode
rem (Windows settings) makes the normal "npm run dist" work without them.
echo This runs "npm run dist" with administrator rights, for every tool of the build.
echo Developer Mode in the Windows settings makes that unnecessary.
echo.
echo Requesting administrator rights...
powershell -NoProfile -Command "Start-Process cmd -Verb RunAs -ArgumentList '/c cd /d \"%~dp0.\" && npm run dist && echo. && echo Build complete. Output: && dir dist && pause'"
