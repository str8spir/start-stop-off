# How we write release notes

One shape for every app in our three repos
([fast-maps-cluster](https://github.com/str8spir/fast-maps-cluster),
[cluster-plus-tuned](https://github.com/str8spir/cluster-plus-tuned),
[start-stop-off](https://github.com/str8spir/start-stop-off)), so a release reads the same wherever it is.

```md
# <App title> <version>: <what changed, in a few words>

![<what the picture shows>](<picture of OUR screen or our gauges, never another app's>)

What changed, for the person in the car, in a few short lines or bullets.

**Tested:** what ran (tests, emulator, PC bench) and whether it was tried in the car (which car).
**Install / update:** Store source `str8spir/<repo>`, channel Releases. <restart needed or not>
```

- The title line is a level-1 heading and starts with the app's title as the Store shows it.
- Pictures show only our own work: our drawn screens, our gauges, photos of our apps in the car. Link to other
  people's repositories instead of showing their apps.
- Say plainly when something is not car-tested yet.
- Credit upstream work by name with a link (Robert Nisipeanu, chyiz, cauliflowermossgrape, ...).
