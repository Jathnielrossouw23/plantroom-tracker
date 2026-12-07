# Plantroom Scan (iPhone / Android)

Opens the tracker and reads NFC tags inside the app, so there is no "tap the notification" step.
Open the app -> hold the phone to the tag -> the plantroom / material page opens.

## Set up (Windows PC)
1. Install Node.js LTS from nodejs.org.
2. In PowerShell:
   npx create-expo-app@latest plantroom-scan --template blank
   cd plantroom-scan
   npx expo install react-native-webview react-native-nfc-manager @react-native-async-storage/async-storage
3. Replace the new `App.js` and `app.json` with the ones from this folder and copy `eas.json` in.
4. Install the build tool and sign in (free Expo account at expo.dev):
   npm install -g eas-cli
   eas login
   eas init
5. iPhone: needs a paid Apple Developer account (apple.com/programs, about 79 GBP a year).
   eas device:create      (opens a link: open it on the iPhone to register it)
   eas build -p ios --profile preview
   When the build finishes (about 15-30 min, built on Expo's Macs) open the link it prints on the iPhone and tap Install.
   Settings > Privacy & Security > Developer Mode: switch ON (iPhone restarts).
6. Android (free, no Apple account): eas build -p android --profile preview, open the link on the phone, install the APK.

On first launch enter the tracker address and your access key. After that the app opens straight into scanning.
If the bundle id com.plantroomtracker.scan is taken, change it in app.json (ios + android).
