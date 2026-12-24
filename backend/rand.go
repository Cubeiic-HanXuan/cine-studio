package main

import "crypto/rand"

// Kept behind a tiny helper so tests can exercise generation without touching
// production randomness. It intentionally always uses crypto/rand.
func randRead(buf []byte) (int, error) {
	return rand.Read(buf)
}
