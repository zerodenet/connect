package main

import (
	"encoding/json"
	"os"
	"testing"
)

func TestSinkRegistrationMatchesSignedOverview(t *testing.T) {
	load := func(name string, dst any) {
		data, err := os.ReadFile("../../znet-sink/package/" + name + ".template.json")
		if err != nil {
			t.Fatal(err)
		}
		if err = json.Unmarshal(data, dst); err != nil {
			t.Fatal(err)
		}
	}
	var app sinkApplication
	var reg sinkRegistration
	load("plugin", &app)
	load("registration", &reg)
	if !validSinkSurfaces(reg.Surfaces, app.Widgets) {
		t.Fatal("current signed application rejected")
	}
	for _, s := range [][]string{reg.Surfaces[:1], {reg.Surfaces[0], reg.Surfaces[0]}, append(reg.Surfaces, "other")} {
		if validSinkSurfaces(s, app.Widgets) {
			t.Fatalf("accepted modified surfaces %v", s)
		}
	}
	if validSinkSurfaces(reg.Surfaces, nil) {
		t.Fatal("accepted missing widget")
	}
	app.Widgets[0].ComponentID = "other"
	if validSinkSurfaces(reg.Surfaces, app.Widgets) {
		t.Fatal("accepted widget for a different component")
	}
}
