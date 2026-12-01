ZoneTracks turns your Homey into a smart family locator by using OwnTracks on your mobile phone to report real-time location updates.
It helps you see where your loved ones are, automate home routines based on arrival and departure, and get better visibility into daily movement.
Perfect for smarter arrivals, home presence automation, and a more connected household.

Generated map images are rendered one at a time in short-lived workers. Each worker exits after producing its image, disposing of its rendering heap. This does not guarantee that the operating system immediately reclaims the process's resident memory. Tracking and the shared map-tile cache remain active in the main app.

Map tiles and their index are stored as files in Homey's userdata storage under an unguessable cache path, avoiding large settings updates when viewing a new map area. Existing cached tiles are migrated automatically without discarding them; the 256-tile limit, seven-day lifetime, and conditional revalidation are unchanged.

Map tiles: When you view a map, ZoneTracks requests the required map tiles from the OpenStreetMap Foundation's community tile service. These requests disclose the approximate map area being viewed and normal network information, such as the Homey connection's IP address and the ZoneTracks application identifier. ZoneTracks does not send names, stored journeys, zone names, avatars, or raw OwnTracks location reports to OpenStreetMap. See the [OSMF Privacy Policy](https://osmfoundation.org/wiki/Privacy_Policy).
