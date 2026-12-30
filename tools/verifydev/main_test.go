package main

import (
	"bytes"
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

func TestSinkManagementMatchesPackagedWorkspace(t *testing.T) {
	read := func(path string) []byte {
		t.Helper()
		data, err := os.ReadFile("../../znet-sink/" + path)
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	var app sinkApplication
	if err := json.Unmarshal(read("package/plugin.template.json"), &app); err != nil {
		t.Fatal(err)
	}
	files := map[string][]byte{
		"ui/manage/index.html": read("ui/management.html"),
		"ui/manage/style.css":  read("ui/style.css"),
		"ui/manage/page.js":    read("ui/page.js"),
	}
	if !validSinkManagement(app, files) {
		t.Fatal("current workspace rejected")
	}
	for _, tc := range []struct{ file, marker string }{
		{"index.html", `data-znet-layout="workspace"`},
		{"index.html", "data-znet-workspace-nav"},
		{"index.html", "data-znet-workspace-main"},
		{"page.js", "znetPlugin.capabilities.call"},
		{"page.js", "znetPlugin.configuration.save"},
	} {
		path := "ui/manage/" + tc.file
		original := files[path]
		files[path] = bytes.ReplaceAll(original, []byte(tc.marker), nil)
		if validSinkManagement(app, files) {
			t.Errorf("accepted page without %s", tc.marker)
		}
		files[path] = original
	}
	app.Pages[0].Styles = nil
	if validSinkManagement(app, files) {
		t.Error("accepted undeclared stylesheet")
	}
	app.Pages[0].Styles = []string{"ui/manage/style.css"}
	for path, original := range files {
		files[path] = nil
		if validSinkManagement(app, files) {
			t.Errorf("accepted page without %s", path)
		}
		files[path] = original
	}
}
