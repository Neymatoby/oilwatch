@echo off
echo ============================================================
echo Rolling back OilWatch to pre-upgrade state (2026-10-31)
echo ============================================================
xcopy /E /I /Y "C:\oil-rig-monitor\backup_build_20261031\dashboard" "C:\oil-rig-monitor\dashboard"
xcopy /E /I /Y "C:\oil-rig-monitor\backup_build_20261031\reports" "C:\oil-rig-monitor\data\reports"
copy /Y "C:\oil-rig-monitor\backup_build_20261031\config.py" "C:\oil-rig-monitor\config.py"
copy /Y "C:\oil-rig-monitor\backup_build_20261031\run.py" "C:\oil-rig-monitor\run.py"
echo Rollback complete! System restored.
pause
