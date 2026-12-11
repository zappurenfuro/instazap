@echo off
rem Command-line automation for Instazap. Examples: see "Automation" in the README.
node --disable-warning=ExperimentalWarning "%~dp0..\server\cli.js" %*
