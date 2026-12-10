{{- /* Sets LanNetworksBandwidth in Preferences.xml, rewriting the file in place so its owner stays Plex's. */ -}}
{{- define "homelab.plexLanNetworksScript" -}}
{{- if not (regexMatch "^([0-9]{1,3}\\.){3}[0-9]{1,3}/[0-9]{1,2}(,([0-9]{1,3}\\.){3}[0-9]{1,3}/[0-9]{1,2})*$" .) }}
{{- fail (printf "plex.lanNetworks must be comma-separated IPv4 CIDRs, got %q" .) }}
{{- end -}}
#!/bin/sh
set -eu
prefs="/config/Library/Application Support/Plex Media Server/Preferences.xml"
want="{{ . }}"
if [ ! -s "$prefs" ]; then
  echo "no Preferences.xml yet; LanNetworksBandwidth is set on the next start"
  exit 0
fi
if grep -q 'LanNetworksBandwidth="' "$prefs"; then
  updated=$(sed -E "s#LanNetworksBandwidth=\"[^\"]*\"#LanNetworksBandwidth=\"$want\"#" "$prefs")
else
  updated=$(sed -E "s#<Preferences #<Preferences LanNetworksBandwidth=\"$want\" #" "$prefs")
fi
case "$updated" in
  *"LanNetworksBandwidth=\"$want\""*) ;;
  *) echo "could not set LanNetworksBandwidth in $prefs" >&2; exit 1 ;;
esac
printf '%s\n' "$updated" > "$prefs"
echo "LanNetworksBandwidth=$want"
{{- end }}
