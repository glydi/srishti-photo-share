SRISHTI FOG PC  -  camera -> Wi-Fi -> this PC -> gallery, no hands

ONE TIME, ON EACH PC
1. Install Node.js 22 or newer (nodejs.org). Edge or Chrome must be installed.
2. Copy this whole "fog" folder to the PC (config.json included: it holds the secret key).
3. In config.json give each PC its own "name" (PC-1, PC-2, ...).
4. Double-click start.bat. Allow it through Windows Firewall when asked (Private networks).
   The window shows the address, port, user name and password to type into the camera.

ON THE CAMERA (Nikon Z8)
Network menu -> Connect to FTP server -> Network settings -> Create profile:
  join the same Wi-Fi as the PC, server type FTP, then the address / port / user name /
  password from the PC window, passive mode ON.
  Options -> Auto upload ON.  Shoot JPEG (or RAW+JPEG with "upload JPEG only").
One camera points at one PC. Several cameras may share a PC.

GOOD TO KNOW
- The PC and the camera must be on the same Wi-Fi, and that Wi-Fi needs internet.
- Give the PC a fixed IP address in the router, or the camera loses it after a restart.
- No internet for a while? Photos wait in the "incoming" folder and go out when it returns.
- The same photo is never added twice, even if two PCs receive it.
- You can also drop photos into "incoming" by hand.
- The admin page shows each fog PC: online / offline, sent, waiting, failed.
- The key can add photos only. It cannot delete. Keep config.json private anyway.
