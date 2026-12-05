# Even app release notes

Version history describes app changes. Check Even Hub for the version currently available to you.

Even Hub accepts at most 500 characters of change notes, including the review note.

## Pending release

- Keep an existing Mac pairing working when the phone and Mac update in either order. You can still send messages, receive replies, and reopen earlier conversations.

- Tell Dot which linked Home device to use for a room. You can assign several clearly identified devices in one instruction. You can ask for a reading, correct the room after a move, or forget the assignment in the paired conversation.

- Delete a selected conversation from your Mac in the paired companion. Saved places and your ChatGPT conversation are managed separately.

- Tell Dot which place to use next time, change it, or ask Dot to forget it. On a compatible Mac, a reply in the paired conversation can complete the change. Saved places are also available in **Saved places**.

Dot Link’s own code and documentation move to Apache License 2.0. The companion includes the project license and attribution alongside third-party notices. Earlier MIT versions keep their original permissions.

## 0.4.17

- Added Italiano and Español to the phone interface and glasses status messages.

Review note: The `location` permission is used for optional phone location sharing via the Even SDK (`startAppLocationUpdates()` and `getAppLocation()`).

## 0.4.16

- Added Italiano and Español to the phone interface and glasses status messages.

Review note: The `location` permission is used for optional phone location sharing via the Even SDK (`startAppLocationUpdates()` and `getAppLocation()`).

## 0.4.15

- Added SwitchBot to Sharing settings. With Mac 0.5.17 or later, turn it on to let Dot use readings from your linked devices and operate supported devices when you ask or under a standing instruction.

Review note: The `location` permission is used for optional phone location sharing via the Even SDK (`startAppLocationUpdates()` and `getAppLocation()`).

## 0.4.14

- Added SwitchBot to Sharing settings. With a compatible Mac you can share device state and optionally let your Dot operate supported devices.

Review note: The `location` permission is used for optional phone location sharing via the Even SDK (`startAppLocationUpdates()` and `getAppLocation()`).

## 0.4.13

- Improved delivery with Mac 0.5.15. If one network address for Dot is unreachable, your Mac automatically tries another available address.
- If you see “Could not send.”, your draft stays in the message box. Tap Send when you want to try again.

Review note: The `location` permission is used for optional phone location sharing via the Even SDK (`startAppLocationUpdates()` and `getAppLocation()`).

## 0.4.11

- See app and Mac versions with Mac, Dot and G2 status. Replies and shared notification alerts go to G2 while it shows Wearing, or to your Dot chat if G2 is in its case or offline.
- With the updated Mac app, Connection details shows where recent replies went, why, and what the glasses reported. Results stay visible if your Mac goes offline.

Review note: The `location` permission is used for optional phone location sharing via the Even SDK (`startAppLocationUpdates()` and `getAppLocation()`).

## 0.4.9

- With the updated Mac app, open Connection details to see when replies went to G2 or your Dot chat and why. If your Mac goes offline, the last results stay visible.
- See both app versions and G2 case status. Replies and shared notification announcements go to G2 while it shows Wearing, or to your chat if G2 is in its case or stays offline.

Review note: The `location` permission is used for optional phone location sharing via the Even SDK (`startAppLocationUpdates()` and `getAppLocation()`).

## 0.4.8

- With the updated Mac app, open Connection details to see when recent replies went to G2 or your Dot chat and why.
- See both app versions and G2 case status. Replies and shared notification announcements go to G2 while it shows Wearing, or to your Dot chat when in the case or still offline after a short wait.

Review note: The `location` permission is used for optional phone location sharing via the Even SDK (`startAppLocationUpdates()` and `getAppLocation()`).

## 0.4.7

- See the Dot Link and Mac versions together, plus Mac, Dot and G2 status.
- With the updated Mac app, get replies on G2 when it shows Wearing, even after reopening Dot Link. If G2 is in its case or stays offline after a short wait, the reply goes to your usual Dot chat. This also applies to Mac notifications your Dot chooses to share.

Review note: The `location` permission is used for optional phone location sharing via the Even SDK (`startAppLocationUpdates()` and `getAppLocation()`).

## 0.4.6

- See **Wearing** when G2 is outside its case. Get replies on G2 after reopening Dot Link with your glasses on.
- With the updated Mac app, replies wait briefly while your phone reconnects. If the glasses are in their case or remain unreachable, find the reply in your usual Dot chat.

Review note: The `location` permission is used for optional phone location sharing via the Even SDK (`startAppLocationUpdates()` and `getAppLocation()`).

## 0.4.5

- See your app and Mac versions together, with Mac and Dot connections and the glasses’ reported case position above the conversation.

Review note: The `location` permission is used for optional phone location sharing via the Even SDK (`startAppLocationUpdates()` and `getAppLocation()`).

## 0.4.4

- Ask on G2 and Dot can answer in your usual Dot chat if you put the glasses away. Dot can also choose where to tell you about a Mac notification you already share.
- On glasses that report only case position, Dot can use G2 after you take it out of the case, even on a desk.

Review note: The `location` permission is used for optional phone location sharing via the Even SDK (`startAppLocationUpdates()` and `getAppLocation()`).

## 0.4.3

- With the updated Mac app, Dot can answer on G2 or in your existing Dot chat. A reply follows the question if you put the glasses in their case. On glasses that report only case status, a pair on your desk can still receive a message.
- The same choice applies when Dot decides to tell you about a shared Mac notification.

Review note: The `location` permission is used for optional phone location sharing via the Even SDK (`startAppLocationUpdates()` and `getAppLocation()`).

## 0.4.2

- Weather can share forecasts and nearby satellite rain estimates with your Dot.
- Choose which locations, Polar data, forecasts and walking plans your Mac saves, for 7 days to 1 year, and delete by source.
- If a Polar update fails temporarily, the app says so and your Mac retries automatically.
- Long messages with links appear faster.

Review note: The `location` permission is used for optional phone location sharing via the Even SDK (`startAppLocationUpdates()` and `getAppLocation()`).

## 0.4.1

- Turn on Weather to share forecasts and nearby satellite rain estimates with your Dot. If you already share forecasts only, you can include nearby rain when asked or later in Sharing settings.
- Choose which locations, Polar data, forecasts and walking plans your Mac saves. Keep new records for 7 days to 1 year and delete by source.

Review note: The `location` permission is used for optional phone location sharing via the Even SDK (`startAppLocationUpdates()` and `getAppLocation()`).

## 0.4.0

- Add nearby rain estimates from NOAA in **Sharing settings → Weather context** on a compatible Mac. You can keep your current MET Norway forecasts or add the new source when you want it.
- Choose which phone locations, Polar observations, weather forecasts and walking plans your Mac saves for your Dot in **Sharing settings → History**.
- Keep new records for seven days, one month, six months or one year. Stop or delete each source separately.

Review note: The `location` permission is used for optional phone location sharing via the Even SDK (`startAppLocationUpdates()` and `getAppLocation()`).

## 0.3.63

- Added optional Polar health sharing, data deletion and profile refresh in Sharing settings.
- Added optional weather context with a separate sharing choice.
- Improved connection guidance and automatic reconnection for phone and Mac connection problems.

Review note: The `location` permission is used for optional phone location sharing via the Even SDK (`startAppLocationUpdates()` and `getAppLocation()`).

## 0.3.59

- Added connection guidance for phone connectivity, Mac connection errors and unreachable Macs, with automatic reconnection.
- Added optional weather context for your shared location or another place you ask about.
- Added a separate weather sharing choice with service terms and source details.

Review note: The `location` permission is used for optional phone location sharing via the Even SDK (`startAppLocationUpdates()` and `getAppLocation()`).

## 0.3.58

- Added connection guidance for phone connectivity, Mac connection errors and unreachable Macs, with automatic reconnection.

## 0.3.57

- Added optional weather context for your shared location or another place you ask about.
- Added a separate weather sharing choice with service terms and source details.

Review note: The `location` permission is used for optional phone location sharing via the Even SDK (`startAppLocationUpdates()` and `getAppLocation()`).

## 0.3.54

- Added optional recent-place history so Dot can refer to places you visited.
- Added separate history consent and a Delete history control, with up to 7 days of storage on your Mac.

Review note: The `location` permission is used for optional phone location sharing via the Even SDK (`startAppLocationUpdates()` and `getAppLocation()`).

## 0.3.51

- Added optional walking-route and terrain information for Dot, with a separate sharing choice.
- Added automatic cancellation of walking and terrain requests when sharing stops or location information expires.

## 0.3.49

- Skip voice activation when Even identifies the whole wake phrase as another speaker.
- Keep the first answer with its question and additional replies on later pages, including location-based answers, with Dot Link for Mac 0.4.24 or later.
- Show web addresses as plain text on your phone and localized placeholders on glasses. Read-aloud skips both web addresses and placeholders.
- Clear the waiting indicator when a location answer arrives after location sharing stops or expires.
- Clarified why network, G2 microphone, location, camera and photo-library access are used.
- Your Mac provides nearby geographic references while location sharing is enabled and caches map data locally.

## 0.3.48

- Skip voice activation when Even identifies the whole wake phrase as another speaker.

## 0.3.47

- Keep the first answer with its question and additional replies on later pages, including location-based answers, with Dot Link for Mac 0.4.24 or later.
- Show web addresses as plain text on your phone and localized placeholders on glasses. Read-aloud skips both web addresses and placeholders.
- Clear the waiting indicator when a location answer arrives after location sharing stops or expires.
- Clarified why network, G2 microphone, location, camera and photo-library access are used.
- Your Mac provides nearby geographic references while location sharing is enabled and caches map data locally.

## 0.3.41

- Updated the phone send button to a paper-plane icon matching the camera and photo controls.

## 0.3.39

- Added camera and photo-library attachments, with previews and removal before sending.
- Added up to four photos per message, with optional typed or dictated text.
- Photo messages follow your automatic speech sending setting; selecting a photo alone never sends it.
- Prevented adding the same photo more than once to a message.

## 0.3.36

- Added Traditional Chinese, Simplified Chinese, French and German to the phone interface and glasses status messages, with automatic language selection.
- Read-aloud now turns off when you change the interface language.

## 0.3.33

- Added Korean to the phone interface and glasses status messages, including automatic selection on Korean-language phones.
- Improved removal of a recognized Hey Dot cue from Korean transcriptions.

## 0.3.31

- Updated app components to address security vulnerabilities.

## 0.3.29

- Moved Revoke this device to the bottom of the Mac connection section.
- Fixed disconnect to stop this device immediately and remember the removal request when the Mac is offline.
- Added automatic retries for pending Mac removal after reopening the app.
- Clarified when Mac removal is pending or disconnect settings could not be saved.
- Update Dot Link for Mac to 0.4.14 or later for reliable removal retries.

## 0.3.25

- Improved the phone message field to grow from one to five lines as you type or dictate, then scroll for longer messages.

## 0.3.23

- Improved phone conversation controls with a rounded message field, history arrows and a read-aloud toggle.
- Improved recording controls with a microphone icon that changes when recording and an adjacent trash icon to discard speech.

## 0.3.21

- Improved connection recovery when reopening the app, without pairing again.
- Reduced brief reconnect indicators while keeping sustained connection failures visible.
- Improved background reconnection after network interruptions.
- Use with Mac 0.4.10 or later for the full connection-recovery improvements.

## 0.3.19

- Added **Disable hold-to-record** to prevent accidental recording from glasses controls or the phone button.
- Kept Hey voice activation and text input available when manual recording is disabled.
- Remembered the setting after reopening the app.

## 0.3.17

- Clarified how to remove connections on the Mac when this phone cannot confirm disconnection.

## 0.3.15

- Kept recording, sending and read-aloud notices beside conversation controls while Mac setup is open.
- Showed connection-code errors beside the pairing input.
- Restored the selected conversation after discarding a recording.

## 0.3.12

- Remembered the read-aloud setting when reopening the app.
- Stopped treating old location measurements as fresh when phone updates stop.

## 0.3.4

- Choose a custom name for Hey voice activation in Operation settings.
- See your chosen name in conversation labels and reply status.
- Change or restore the name without restarting the app.
- Clearer default-name and microphone guidance, with unavailable-name messages while typing.
- Removed the redundant voice-ready message.
- Keep save-failure warnings visible while editing a name.

## 0.3.1

- Added optional Hey dot voice activation in English and Japanese.
- Added a Hey dot switch in Operation settings alongside hold-to-talk.
- Added automatic recording stop on silence, respecting automatic send.
- Added wake detection pause during read-aloud replies.
- Fixed recognition status remaining after no speech.
- Improved chat position retention when wake input ends without speech or is discarded.
- Improved Japanese wake-phrase removal from transcribed text.

## 0.3.0

- Added optional Hey dot voice activation, with English and Japanese pronunciation support.
- Added a listening prompt on G2 after the wake phrase is detected.
- Added automatic recording stop after a short silence, while respecting your automatic-send setting.
- Added a Hey dot switch in Operation settings; hold-to-talk remains available.
- Added automatic pause of wake detection during read-aloud replies.

## 0.2.38

- Fixed the latest conversation not appearing after a connection interruption during startup.
- Combined Mac setup, pairing, and device disconnection in one section.
- Added step-by-step Tailscale setup instructions for iPhone.
- Added a Copy URL button for the Mac download link, with success and failure messages.
- Improved pairing-code visibility and scrolling while using the iPhone keyboard.
- Fixed screen shifting after dismissing the keyboard and tapping the Mac download URL.
