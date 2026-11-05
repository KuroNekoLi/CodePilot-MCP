# Postman header sync

Place `codepilot.postman.json` in an approved project root. The file contains only source paths, YAML property names, Postman IDs, and header names. Never put YAML values or API keys in it.

```json
{
  "version": 1,
  "yaml_source": "relative/path/application.yml",
  "targets": {
    "s1": {
      "collection_id": "bare-collection-id",
      "collection_uid": "owner-id-collection-id",
      "request_id": "request-id",
      "yaml_property": "ctbc.authorization.gbp-nvbk-sip",
      "header": "Authorization"
    }
  }
}
```

The installed Postman MCP exposes `getCollection` and `updateCollectionRequest`, but not `getCollectionRequest`. Therefore `collection_uid` is required for readback while `collection_id` is the bare ID used for updates. Run `postman_sync_header` with `action: "preview"`, inspect the redacted target and `remote_hash`, then use `action: "apply"` with that hash. Apply requests a Chat/Work confirmation, rereads the remote request to detect changes, updates only `headerData`, and rereads to verify the new value. The value is never returned. If the host cannot show the approval, the tool fails closed.

This tool refuses duplicate target headers and remote header metadata that `updateCollectionRequest` cannot preserve. A failed readback after a remote update is reported as unverified; inspect the Postman request before retrying.
