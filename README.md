# Horkul Racing Sim Driver Trainer

Drills and slip angle alerts for iRacing, running locally in your browser.

Unofficial project, not affiliated with or endorsed by iRacing.

## What it looks like

These clips show the real app running on simulated wheel, pedal and telemetry input.

**Steering drill:** follow the blue guide wheel and get a score for each repetition.

![Steering drill: a blue guide wheel and an orange wheel turn left then right, with both traces drawn on a chart below](docs/steering-drill.gif)

**Trail braking drill:** brake past the start pressure, then release along the blue line.

![Trail braking drill: three brake releases drawn against the target line, scoring higher each time, then the scorecard](docs/trail-braking-drill.gif)

**Slip angles:** see front and rear slip angles against your target window. This one replays a made-up lap.

![Slip angles screen: front and rear gauges move in and out of the target window while a lap replays](docs/slip-angles.gif)

## Start it

1. Install Python 3.8 or newer (python.org), ticking "Add python.exe to PATH".
2. Double-click `run.bat`. Your browser opens http://localhost:8765
   (use Chrome or Edge). Keep the black window open while you use the app.
3. Press a pedal once so the browser can see the wheel.
4. Click **Setup**, pick your Moza R9, and map each control:
   press **Detect** next to a control and move it for 3 seconds,
   then press **Set released** and **Set fully pressed** for each pedal.
   For steering, enter the wheel rotation set in Moza Pit House
   (for example 900) and press **Set centre** with the wheel straight.
5. Click **Sound off** to turn sound on. The − and + buttons beside it change the volume of every sound.

The page has to come from `trainer.py` (http://localhost:8765), not be
opened as a file: browsers only report game controllers to secure pages.

## Status

- Step 1, shell and inputs: done.
- Step 2, steering drill: done. Pick Steering, set the target, press Start and follow the blue wheel. During a session the wheels fill the screen and a flute tone follows the guide wheel (sound is on by default and starts on your first click). Pick Slalom as the direction to go left, then right, through the centre. The pause between repetitions is 0 by default and can go up to 10 s. Press Stop (or Esc) for the scorecard.
- Step 3, trail braking drill: done. Pick Trail braking, choose a preset or set the target, press Start. Brake past the start pressure, then release along the blue line: low beeps mean release faster, high beeps mean hold it longer. Press Stop for the scorecard.
- Step 4, slip angle mode: done, waiting on a sign check against a real MX-5 lap. It needs `pip install pyirsdk` once. Run `run.bat`, open Slip angles and get in the car. A soft flute note holds while an axle is in its target window: a low one for the front, a higher one for the rear. Press "Test alert sounds" to hear them without iRacing. To look at a lap, press Alt+L in the car to record, then load the .ibt file from Documents\iRacing\telemetry with "Load .ibt file". To try the page without iRacing: `python trainer.py --fake-iracing`.

## Development

Tests need Node.js 18+: `npm test` (or `node --test tests/*.test.mjs`).

## License

MIT, see [LICENSE](LICENSE).
