# Angular → Java BFF → routing/transformation → SQL

`fullstack_trace` is a read-only static evidence tool in CodePilot. It preserves the existing Kotlin Retrofit tools. It does not execute HTTP, SQL, build commands or JOLT, connect to a database, modify business source, or execute target dependency JARs. Configured dependency classes can now be decompiled and incorporated into the graph; see JAR_ANALYSIS.md.

## Invocation

After reloading the updated Mac Gateway and refreshing ChatGPT tools, select CodePilot MCP - Mac and ask:

> Use fullstack_trace on the approved gbp project, query getAllOptionsTest. Explain the Angular entry, BOA route registration/mapping, service, Java method, request/response transformations, SQL tables/bindings, and all unresolved links. Cite the source lines. Do not label deployment scripts as live database state.

Tool arguments:

```json
{"project_id":"<approved project ID>","query":"getAllOptionsTest","max_nodes":120}
```

Other queries can be a literal endpoint, service ID, class name or table name. Use a specific query; a broad term can reach expansion/output limits. A differently located frontend checkout must be separately approved; this tool never silently scans outside the supplied project.

## Evidence and interpretation

Every node has a project-relative path, one-based inclusive line range, full-file SHA-256 and origin (`source`, `configuration` or `deployment_sql`). JSON mappings additionally include a JSON pointer; their line range covers the containing JSON file. Edges distinguish explicit configuration from static candidates. Ambiguous class/resource names and Java calls remain candidates. All nodes and paths remain unverified at runtime.

`end_to_end_status=static_candidate_path` means a directed candidate path from an Angular HTTP call through route and Java evidence to SQL was found. It does not mean the API ran. `unresolved` means a path was not found in the scanned material. Missing layers, unresolved symbols and scan omissions are returned. Finding separate Angular/Java/SQL nodes is not by itself an end-to-end path.

## Supported source patterns

- Angular: TypeScript AST for typed HttpClient calls, literal/top-level constant URLs, dynamic URL and payload expressions, service metadata, field assignments, class method ownership/local calls, external component templates, HTML input/output/two-way bindings. These are structural evidence, not full interprocedural data-flow proofs.
- BOA: INSERT scripts for BOA_URIS and BOA_URI_TXN_BPM_PROCESS_MPNG. Joins require channel, entity, URI ID and operation ID; matching URI IDs alone are insufficient. Service IDs such as springsInvoker.CODE.json connect to XML service definitions. Script rows are never assumed deployed.
- Java/Spring: service/component/repository beans, XML bean declarations, service bean/method configuration, lexical class/method definitions and typed receiver candidates, superclass references, mapping annotations, request/response transformer definitions, candidate setter/map field mappings.
- Transformations: custom transformer class references, XML/JSON resource references, JOLT operation/spec field mappings (not evaluation).
- SQL: method-contained SQL string fragments around common JPA/JDBC calls, setParameter bindings, query annotations, SQL script table/parameter names, MyBatis statement namespaces and mapper method/statement references.

## Boundaries

Java uses conservative lexical extraction rather than a Java compiler. It does not prove overloads, dependency injection profiles, reflection, interface dispatch, arbitrary local call chains, nested classes, annotation constants or complete request/response DTO semantics. Spring class prefixes are reported but are not used to invent a full deployed URL. SQL assembly, CTE/quoted identifiers, vendor DSLs, Oracle alternative quoting, stored procedures and dynamic MyBatis fragments may be incomplete. Local source/configuration plus configured JAR classes are analyzed. Unresolved IDE symbols and ambiguous versions remain explicit gaps.

The scanner rejects unapproved roots and escaping paths, skips symlinks, dependency/build/cache directories, documentation/deployment bundles (`Document`, `ForCICD`) and sensitive configuration names. Limits: 2 MiB per file, 30000 eligible files, 150000 directory entries, 512 MiB of searched source per expansion pass, six expansion rounds, 240 parsed files and 10–200 output nodes. Limit hits are reported as truncation. Files are read transiently; the tool does not persist a source index. Each query scans again and can take tens of seconds in GBP. Source hashes make the returned evidence inspectable even if files later change.

## Validation on 2026-11-02

Automated fixtures cover a connected Angular → BOA routing → bean → Java → SQL path with request JOLT and response transformer branches, wrong-channel route collisions, comments, dynamic URLs, template/method ownership, SQL annotations, XML mapper parameters, unapproved access and a symlink outside the project. These are fixture results, not a production endpoint test.

The real GBP query `getAllOptionsTest` was called through a new local MCP client. It scanned 8917 eligible files (~265 MB), parsed four relevant files, and returned route registration/mapping → BOA_TW_007 → CustomDropdownService.getAllOptions plus request/response transformers. It did not establish Angular usage of this test endpoint or SQL inside the vendor superclass. Unresolved `DropdownService`/request transformer dependencies are correctly reported. No database rows or HTTP responses were checked. The acceptance JSON is saved in the task workspace, not the GBP repository.

The JAR boundary was subsequently extended; the original source-only acceptance above is historical. JAR_FLOW_ACCEPTANCE.json records the newer path into DDDGGetBsnsEvntDtlOracle and its SQL. Live ChatGPT discovery/use of the new tools is pending a Tunnel reconnect and tool refresh. The running Tunnel was deliberately left unchanged under the user's earlier deferred-reconnect choice.
