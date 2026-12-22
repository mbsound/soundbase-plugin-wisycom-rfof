# Wisycom RFoF for SoundBase

A SoundBase plugin for Wisycom's RF over fiber units: the MFL and MFLC fiber links, the BFLx2 fiber link,
the MATF fiber matrix, and the powered antennas (BFA, LFA, ADFA) connected to them.

The Wisycom antenna combiners and splitters are in the Wisycom Antenna Devices plugin, and the receivers,
transmitters and chargers in the Wisycom plugin. A powered antenna is reached through the unit it is connected
to, so antennas on a MATF or BFLx2 appear here.

## Supported units

| Unit | Card | Connection |
|---|---|---|
| MFL, MFLC | five cards: an overview with the RF level of each of the four card slots side by side, then one per fiber card with its RF level, whether it is on and overloaded, and on a receive card the optical power | Ethernet |
| BFLx2 (also a PFL portable box, which is taken up as the BFLx2 inside it) | three cards: an overview with a level bar for each of the two fiber channels (RF level on a transmitting unit, optical power on a receiving one), then one per channel with its mode, gain, booster, and the band it passes or the IFB amplifier output | Ethernet |
| MATF | ten cards: the output levels with the matrix setting, supply lights and temperature; the eight inputs with their lights, sides and gains; and one per input slot, with the optical power of each side for an optical board; its alarms are listed in the settings, with a reset | Ethernet |
| BFLT1, BFLR1 | one card: the link and boost lights, RF mode, gain, optical power, and on a BFLT1 the filter in use | Bluetooth (see below) |
| BFA, LFA, ADFA | gain, filter and the DC alarms | through the MATF or BFLx2 they are connected to |

Every setting the unit has is in its settings dialog.

## Connecting

Units on the local network are found automatically. A unit on another subnet can be added by its IP address
(data port 2101).

A Wisycom unit takes one controller at a time. Add each unit in one place only: here or in Wisycom Manager.
The plugin takes up only the units that announce themselves as one of the products above, so it can run beside
the other Wisycom plugins.

## Bluetooth

The BFLT1 and BFLR1 have no network port: they are reached over Bluetooth, from the computer SoundBase runs on.

- Turn on **Bluetooth discovery** in the plugin settings. It is off by default, and while it is off the plugin
  does not use Bluetooth at all. With it on, the units in range are listed like any other unit.
- The first time a unit is connected, the connection has to be approved on the unit itself. SoundBase waits up
  to a minute for that; if it takes longer, approve it and connect again. Stay close to the unit for this first
  connection. After that the unit connects without asking, also after SoundBase is restarted.
- The computer needs Bluetooth, switched on, and SoundBase needs permission to use it (on a Mac: System
  Settings, Privacy & Security, Bluetooth).
- A unit needs firmware 1.1.0-rc2 or later.
- One controller at a time: while the unit is connected here, close any other connection to it.

## Trying it with nothing attached

Turn on **Simulated units** in the plugin settings: one simulated unit appears for every product, with the
three powered antennas on the simulated MATF.

## Development

```sh
npm install
npm test
npm run doctor
npm run manifest
npm run smoke
```

## License

MIT
