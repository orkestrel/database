import type { ColumnSchema, CursorInterface } from '@src/core'
import type { DatabaseInterface, IndexMap, RowOf, TableInterface } from '@src/core'
import { createDatabase, createInMemoryDriver, isDatabaseError, StorageRecorder } from '@src/core'
import type {
	Matrix,
	MatrixCase,
	MatrixTransitionOptions,
	MatrixValue,
	StateScenario,
	TLACase,
} from '@orkestrel/test'
import {
	attempt,
	booleanShape,
	integerShape,
	jsonShape,
	nullableShape,
	numberShape,
	optionalShape,
	stringShape,
} from '@orkestrel/contract'
import type {
	AggregateOperation,
	ColumnMap,
	ConditionOperator,
	QueryInput,
	ReadInput,
	Row,
} from '@src/core'
import type { FieldPath } from '@orkestrel/contract'
import {
	applyQuery,
	computeAggregate,
	filterRows,
	readPlannedAggregate,
	readPlannedRows,
} from '@src/core'
import {
	buildMatrixSubjects,
	collect,
	createTeardown,
	executeScenarios,
	parseMatrix,
	resolveRoot,
	waitForEvent,
} from '@orkestrel/test'
import type { JSONDriver } from '@src/server'
import type { TeardownInterface } from '@orkestrel/test'
import { fileURLToPath } from 'node:url'
// Server-test setup — node-only helpers, loaded after `setup.ts` for the node
// `src:server` test project. `node:fs` / `node:path` imports belong here, never
// in `setup.ts`, which browser projects also load. Anchor every path to a
// `createScratch` directory or to a caller-supplied config path, so the runner's
// cwd never matters (see `.claude/rules/tests.md` § Shared test infrastructure).

import type { DriverInterface, TableSchema } from '@src/core'
import type { Diagnostic } from '@orkestrel/probe/server'
import type { ESTree } from 'vite'
import type { ExportKeyword, SurfaceSymbol } from '@orkestrel/guide'
import type { ScratchInterface } from '@orkestrel/test/server'
import { computeSymbolKey } from '@orkestrel/guide'
import { createRequire } from 'node:module'
import type { SQLiteDatabaseInterface, SQLiteValue } from '@orkestrel/sqlite'
import { createSQLiteDatabase } from '@orkestrel/sqlite'
import {
	compileQuerySQL,
	createJSONDriver,
	createSQLiteDriver,
	SQLiteDriver as SQLiteDriverClass,
	planSQLiteQuery,
	quoteIdentifier,
	schemaToIndexes,
	schemaToTable,
} from '@src/server'
import { createScratch } from '@orkestrel/test/server'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import {
	closeSync,
	mkdirSync,
	openSync,
	readFileSync,
	readdirSync,
	statSync,
	writeSync,
} from 'node:fs'
import { parseProjectConfig, scanDiagnostics } from '@orkestrel/probe/server'
import { parseSync } from 'vite'
import { spawnSync } from 'node:child_process'
import { Worker } from 'node:worker_threads'

// The compiler this workspace installs, run as a command rather than called in
// process: the command and its plain-text diagnostics are the same across the
// compiler majors this toolchain supports, and its in-process API is not. It is
// resolved from this module, so the compiler that reads a guide fence and an entry
// barrel is the one this workspace's own `check` script runs.
const COMPILER = join(
	dirname(createRequire(import.meta.url).resolve('typescript/package.json')),
	'bin/tsc',
)
// The source extensions a relative specifier resolves through, in resolution order.
// A published specifier spells its target `.js`; the file beside it is `.ts`.
const SOURCE_EXTENSIONS: readonly string[] = ['.ts', '.tsx', '.mts', '.cts']
// The compiled-specifier suffix a TypeScript source file is reached through.
const COMPILED_SUFFIX = /\.(?:m|c)?js$/u

/**
 * Carries one executable guide fence and its exact source location.
 */
export interface GuideFenceModule {
	readonly ordinal: number
	readonly line: number
	readonly path: string
	readonly source: string
}

/**
 * Describes one module the parser read: whether its source is a module or a script, the
 * parser's first refusal, and the top-level statements it carries.
 */
export interface ParsedModule {
	readonly form: 'module' | 'script'
	readonly refusal: string | undefined
	readonly statements: readonly ESTree.Statement[]
}

/**
 * Formats compiler diagnostics for a fail-closed entry-surface error.
 *
 * @param diagnostics - The compiler diagnostics to format
 * @returns Stable newline-delimited diagnostic text
 */
export function formatCompilerDiagnostics(diagnostics: readonly Diagnostic[]): string {
	return diagnostics.map((diagnostic) => diagnostic.message).join('\n')
}

/**
 * Throws when a compiler phase produced diagnostics.
 *
 * @param phase - The compiler phase being checked
 * @param diagnostics - Diagnostics produced by that phase
 */
export function checkCompilerDiagnostics(phase: string, diagnostics: readonly Diagnostic[]): void {
	if (diagnostics.length === 0) return
	throw new Error(`${phase} failed:\n${formatCompilerDiagnostics(diagnostics)}`)
}

/**
 * Reads one module's top-level statements off the parser Vite re-exports.
 *
 * @param source - The module text to parse
 * @param name - The filename the parser reads the source language from
 * @returns Whether the source is a module or a script, the parser's first refusal, and the
 *   statements
 *
 * @remarks
 * The subject is what a declaration carries, so a parser answers it and a pattern does not.
 * `form` reports the parser's own module detection: a file carrying no import and no export
 * is a script, which is what the compiler refuses an entry barrel for.
 *
 * @example
 * ```ts
 * scanModuleSource('export const value = 1\n', 'module.ts').form // 'module'
 * ```
 */
export function scanModuleSource(source: string, name: string): ParsedModule {
	const parsed = parseSync(name, source)
	const [refusal] = parsed.errors
	return {
		form: parsed.program.sourceType === 'module' ? 'module' : 'script',
		refusal: refusal?.message,
		statements: parsed.program.body,
	}
}

/**
 * Reads one module file's top-level statements.
 *
 * @param path - The absolute module path
 * @returns The parsed module
 *
 * @throws Thrown when the parser refuses the file, naming its first refusal.
 */
export function readModuleStatements(path: string): ParsedModule {
	const parsed = scanModuleSource(readFileSync(path, 'utf8'), path)
	if (parsed.refusal !== undefined) {
		throw new Error(`The parser refused ${path}: ${parsed.refusal}`)
	}
	return parsed
}

/**
 * Resolves the source file one module specifier names.
 *
 * @param from - The module the specifier is written in
 * @param specifier - The relative specifier to resolve
 * @returns The absolute source file the specifier reaches
 *
 * @throws Thrown when no source file sits at the specifier, naming both.
 *
 * @remarks
 * A published specifier spells its target `.js`, `.mjs`, or `.cjs` and the file beside it is
 * `.ts`, so the suffix is dropped before each source extension is tried. A specifier naming a
 * directory resolves to that directory's own entry file.
 */
export function resolveModuleFile(from: string, specifier: string): string {
	const target = resolve(dirname(from), specifier)
	const stem = target.replace(COMPILED_SUFFIX, '')
	const candidates = [
		...(stem === target ? [target] : []),
		...SOURCE_EXTENSIONS.map((extension) => `${stem}${extension}`),
		...SOURCE_EXTENSIONS.map((extension) => join(stem, `index${extension}`)),
	]
	for (const candidate of candidates) {
		if (statSync(candidate, { throwIfNoEntry: false })?.isFile() === true) return candidate
	}
	throw new Error(`Unable to resolve '${specifier}' from ${from}`)
}

/**
 * Reads the names one top-level declaration binds.
 *
 * @param statement - The statement to read
 * @returns Each name the statement declares, an empty list for a statement that declares none, or
 *   `undefined` when a variable declarator binds a destructuring pattern rather than a name
 */
export function readDeclaredNames(statement: ESTree.Statement): readonly string[] | undefined {
	if (statement.type === 'VariableDeclaration') {
		const names: string[] = []
		for (const declarator of statement.declarations) {
			if (declarator.id.type !== 'Identifier') return undefined
			names.push(declarator.id.name)
		}
		return names
	}
	if (
		statement.type === 'FunctionDeclaration' ||
		statement.type === 'ClassDeclaration' ||
		statement.type === 'TSTypeAliasDeclaration' ||
		statement.type === 'TSInterfaceDeclaration' ||
		statement.type === 'TSEnumDeclaration' ||
		statement.type === 'TSModuleDeclaration'
	) {
		const declared = statement.id
		return declared !== null && declared.type === 'Identifier' ? [declared.name] : []
	}
	return []
}

/**
 * Reads the export name one module export specifier carries.
 *
 * @param name - The specifier's local or exported name node
 * @returns The name as written
 */
export function readExportName(name: ESTree.ModuleExportName): string {
	return name.type === 'Literal' ? name.value : name.name
}

/**
 * Reports whether one re-export form is explicitly type-only.
 *
 * @param statement - The re-exporting statement
 * @param specifier - The specifier being read, or `undefined` for `export *`
 * @returns True if either the statement or the specifier is type-only; false otherwise
 *
 * @remarks
 * The parser marks a statement that carries a type declaration — `export interface`,
 * `export type`, `export declare const` — with a `type` export kind too, so this reads only
 * the specifier and `export *` forms, where the kind names the caller's own `type` keyword.
 */
export function isTypeOnlyExport(
	statement: ESTree.ExportNamedDeclaration | ESTree.ExportAllDeclaration,
	specifier: ESTree.ExportSpecifier | undefined,
): boolean {
	return statement.exportKind === 'type' || specifier?.exportKind === 'type'
}

/**
 * Classifies one supported top-level declaration.
 *
 * @param statement - The declaration to classify
 * @returns Its Guide surface keyword, or `undefined` when the form is unsupported
 *
 * @remarks
 * `let`, `var`, `enum`, and `namespace` are unsupported, and each reads as `undefined` here so
 * the caller refuses it by name.
 */
export function classifyEntryDeclaration(statement: ESTree.Statement): ExportKeyword | undefined {
	if (statement.type === 'TSTypeAliasDeclaration') return 'type'
	if (statement.type === 'TSInterfaceDeclaration') return 'interface'
	if (statement.type === 'ClassDeclaration') return 'class'
	if (statement.type === 'FunctionDeclaration') return 'function'
	if (statement.type === 'VariableDeclaration' && statement.kind === 'const') return 'const'
	return undefined
}

/**
 * Resolves one exported name to the keywords its declarations carry.
 *
 * @param path - The module the name is read from
 * @param name - The exported name to resolve
 * @param entry - The entry path used for error context
 * @param visited - The modules already asked for this name, which stops a re-export cycle
 * @returns One keyword per supported declaration the name resolves to, empty when the module
 *   gives the name nothing
 *
 * @throws Thrown when the name resolves to a type-only form, to an unsupported declaration, or
 *   to a destructured export declarator.
 *
 * @remarks
 * A local `export { name }` reads that name's declaration in the same file, so a name bound by
 * an import rather than by a declaration resolves to nothing and its caller refuses it.
 */
export function resolveExportKeywords(
	path: string,
	name: string,
	entry: string,
	visited: ReadonlySet<string>,
): readonly ExportKeyword[] {
	if (visited.has(path)) return []
	const seen = new Set([...visited, path])
	const parsed = readModuleStatements(path)
	const keywords: ExportKeyword[] = []
	for (const statement of parsed.statements) {
		const declaration =
			statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement
		if (declaration === null) continue
		const names = readDeclaredNames(declaration)
		if (names === undefined) {
			throw new Error(`Entry '${entry}' export '${name}' has unsupported declaration`)
		}
		if (!names.includes(name)) continue
		const keyword = classifyEntryDeclaration(declaration)
		if (keyword === undefined) {
			throw new Error(`Entry '${entry}' export '${name}' has unsupported declaration`)
		}
		keywords.push(keyword)
	}
	if (keywords.length > 0) return keywords
	for (const statement of parsed.statements) {
		if (statement.type === 'ExportNamedDeclaration' && statement.source !== null) {
			for (const specifier of statement.specifiers) {
				if (readExportName(specifier.exported) !== name) continue
				if (isTypeOnlyExport(statement, specifier)) {
					throw new Error(`Entry '${entry}' export '${name}' is type-only`)
				}
				const target = resolveModuleFile(path, statement.source.value)
				keywords.push(
					...resolveExportKeywords(target, readExportName(specifier.local), entry, seen),
				)
			}
		}
		if (statement.type === 'ExportAllDeclaration' && statement.exported === null) {
			const reached = resolveExportKeywords(
				resolveModuleFile(path, statement.source.value),
				name,
				entry,
				seen,
			)
			if (reached.length > 0 && isTypeOnlyExport(statement, undefined)) {
				throw new Error(`Entry '${entry}' export '${name}' is type-only`)
			}
			keywords.push(...reached)
		}
	}
	return keywords
}

/**
 * Reads the public Guide surface one module exports.
 *
 * @param path - The module to read
 * @param entry - The entry path used for error context
 * @param visited - The modules already read, which stops an `export *` cycle
 * @returns One symbol per exported name and supported declaration keyword, in source order
 *
 * @throws Thrown when the module is not an ES module, or when an export is a default, a
 *   type-only form, or an unsupported declaration.
 */
export function shapeEntrySymbols(
	path: string,
	entry: string,
	visited: ReadonlySet<string>,
): readonly SurfaceSymbol[] {
	if (visited.has(path)) return []
	const seen = new Set([...visited, path])
	const parsed = readModuleStatements(path)
	if (parsed.form !== 'module') throw new Error(`Missing TypeScript module '${entry}'`)
	const symbols: SurfaceSymbol[] = []
	for (const statement of parsed.statements) {
		if (statement.type === 'ExportDefaultDeclaration') {
			throw new Error(`Entry '${entry}' contains unsupported default export`)
		}
		if (statement.type === 'ExportAllDeclaration') {
			if (statement.exported !== null) {
				const named = readExportName(statement.exported)
				throw new Error(`Entry '${entry}' export '${named}' has unsupported declaration`)
			}
			const typed = isTypeOnlyExport(statement, undefined)
			for (const symbol of shapeEntrySymbols(
				resolveModuleFile(path, statement.source.value),
				entry,
				seen,
			)) {
				if (typed) throw new Error(`Entry '${entry}' export '${symbol.name}' is type-only`)
				symbols.push(symbol)
			}
			continue
		}
		if (statement.type !== 'ExportNamedDeclaration') continue
		const declaration = statement.declaration
		if (declaration !== null) {
			const keyword = classifyEntryDeclaration(declaration)
			const names = readDeclaredNames(declaration)
			if (names === undefined) {
				const bound =
					declaration.type === 'VariableDeclaration'
						? declaration.declarations.find((item) => item.id.type === 'Identifier')
						: undefined
				const named =
					bound !== undefined && bound.id.type === 'Identifier' ? bound.id.name : declaration.type
				throw new Error(`Entry '${entry}' export '${named}' has unsupported declaration`)
			}
			for (const name of names) {
				if (keyword === undefined) {
					throw new Error(`Entry '${entry}' export '${name}' has unsupported declaration`)
				}
				symbols.push({ name, keyword })
			}
			continue
		}
		for (const specifier of statement.specifiers) {
			const name = readExportName(specifier.exported)
			if (name === 'default') {
				throw new Error(`Entry '${entry}' contains unsupported default export`)
			}
			if (isTypeOnlyExport(statement, specifier)) {
				throw new Error(`Entry '${entry}' export '${name}' is type-only`)
			}
			const source = statement.source
			const origin = source === null ? path : resolveModuleFile(path, source.value)
			const keywords = resolveExportKeywords(
				origin,
				readExportName(specifier.local),
				entry,
				new Set<string>(),
			)
			if (keywords.length === 0) {
				throw new Error(`Entry '${entry}' export '${name}' has no declaration`)
			}
			for (const keyword of keywords) symbols.push({ name, keyword })
		}
	}
	return symbols
}

/**
 * Reads the path aliases one TypeScript project resolves to, as absolute targets.
 *
 * @param config - The TypeScript configuration to read
 * @returns Each declared alias mapped to its absolute targets, empty when the project declares none
 *
 * @remarks
 * A scratch project that extends this one and declares its own `paths` replaces the inherited
 * set rather than merging with it, so an overlay carries these entries forward. Each target is
 * resolved against the invoked configuration's own directory, which is where this package
 * declares its aliases; a target declared by a base configuration in another directory would
 * resolve wrongly, and this reader states no support for that shape.
 *
 * @throws Thrown when the compiler fails to start or refuses to print the configuration.
 */
export function readProjectAliases(config: string): Readonly<Record<string, readonly string[]>> {
	const configPath = resolve(config)
	const root = dirname(configPath)
	const printed = spawnSync(process.execPath, [COMPILER, '--showConfig', '-p', configPath], {
		cwd: root,
		encoding: 'utf8',
		windowsHide: true,
	})
	if (printed.error !== undefined) throw printed.error
	if (printed.status !== 0) {
		throw new Error(
			`The compiler refused to print the configuration of ${configPath}: ${`${printed.stderr ?? ''}${printed.stdout ?? ''}`.trim()}`,
		)
	}
	const options = parseProjectConfig(`${printed.stdout ?? ''}`)?.compilerOptions
	if (options === null || typeof options !== 'object' || !('paths' in options)) return {}
	const declared = options.paths
	if (declared === null || typeof declared !== 'object') return {}
	const aliases: Record<string, readonly string[]> = {}
	for (const alias of Object.keys(declared)) {
		const targets: unknown = Reflect.get(declared, alias)
		if (!Array.isArray(targets)) continue
		const resolved: string[] = []
		for (const target of targets) {
			if (typeof target === 'string') resolved.push(resolve(root, target))
		}
		aliases[alias] = resolved
	}
	return aliases
}

/**
 * Compiles one file set against the caller's project and reads what the compiler reported.
 *
 * @param config - The TypeScript configuration the scratch project extends
 * @param files - The absolute files the scratch project selects
 * @param aliases - The path aliases the scratch project declares, empty to inherit the caller's
 * @returns One record per diagnostic the compiler printed, in its own order
 *
 * @throws Thrown when the compiler fails to start or writes to its error stream.
 *
 * @remarks
 * The scratch project extends the caller's, selects the named files through `files`, and clears
 * `include`, so nothing the caller's own selection carries is compiled beside them. The compiler
 * runs from the caller project's directory, so every path it prints is relative to that
 * directory and reads against it.
 */
export function readProjectDiagnostics(
	config: string,
	files: readonly string[],
	aliases: Readonly<Record<string, readonly string[]>>,
): readonly Diagnostic[] {
	const configPath = resolve(config)
	const root = dirname(configPath)
	const temp = join(root, 'tmp')
	mkdirSync(temp, { recursive: true })
	const scratch = createScratch({ parent: temp, prefix: 'database-project-' })
	try {
		const project = {
			extends: configPath,
			compilerOptions:
				Object.keys(aliases).length === 0 ? { noEmit: true } : { noEmit: true, paths: aliases },
			files: [...files],
			include: [],
		}
		const path = scratch.write('tsconfig.json', `${JSON.stringify(project, undefined, '\t')}\n`)
		const compiled = spawnSync(
			process.execPath,
			[COMPILER, '--noEmit', '--pretty', 'false', '-p', path],
			{ cwd: root, encoding: 'utf8', windowsHide: true },
		)
		if (compiled.error !== undefined) throw compiled.error
		// No case ends the child on a signal: the host has no deterministic way to do so, so this
		// guard is proved only by reading and by the compiler options refusal case beside it.
		if (compiled.signal !== null) {
			throw new Error(`The compiler ended on signal ${compiled.signal} before it finished`)
		}
		const refused = `${compiled.stderr ?? ''}`.trim()
		if (refused.length > 0) {
			throw new Error(`The compiler wrote ${refused} to its error stream`)
		}
		return scanDiagnostics(`${compiled.stdout ?? ''}`)
	} finally {
		scratch.destroy()
	}
}

/**
 * Fails closed on every diagnostic the entry graph's own sources carry.
 *
 * @param config - The TypeScript configuration governing the entries
 * @param files - The absolute entry files to compile
 *
 * @throws Thrown when the compiler reported an options, syntax, or semantic diagnostic against
 *   the project or against a file inside the caller's `src` tree.
 *
 * @remarks
 * A diagnostic naming no file is the project's own, and a diagnostic in a file the parser also
 * refuses is a syntax fault, so each reads under the phase it belongs to. A diagnostic in a file
 * outside `src` belongs to a source the entry imports rather than to the published surface, so
 * it is left to that file's own suite.
 */
export function checkEntryDiagnostics(config: string, files: readonly string[]): void {
	const root = dirname(resolve(config))
	const source = join(root, 'src')
	const options: Diagnostic[] = []
	const syntax: Diagnostic[] = []
	const semantics: Diagnostic[] = []
	for (const diagnostic of readProjectDiagnostics(config, files, {})) {
		const named = diagnostic.path
		if (named === undefined) {
			options.push(diagnostic)
			continue
		}
		const file = resolve(root, named)
		const location = relative(source, file)
		if (location !== '' && (location.startsWith('..') || isAbsolute(location))) continue
		const refusal =
			statSync(file, { throwIfNoEntry: false })?.isFile() === true
				? scanModuleSource(readFileSync(file, 'utf8'), file).refusal
				: undefined
		if (refusal === undefined) semantics.push(diagnostic)
		else syntax.push(diagnostic)
	}
	checkCompilerDiagnostics('TypeScript options', options)
	checkCompilerDiagnostics('TypeScript syntax', syntax)
	checkCompilerDiagnostics('TypeScript semantics', semantics)
}

/**
 * Locates Guide-extracted fence bodies in their original document.
 *
 * @param document - The complete guide text
 * @param fences - Verbatim bodies returned by `Guide.patterns()`
 * @param directory - The temporary project directory
 * @returns Fence modules labeled by ordinal and original source line
 */
export function locateGuideFences(
	document: string,
	fences: readonly string[],
	directory: string,
): readonly GuideFenceModule[] {
	return Iterator.from(fences.entries()).reduce<{
		readonly cursor: number
		readonly modules: readonly GuideFenceModule[]
	}>(
		(previous, [index, source]) => {
			const cursor = previous.cursor
			const position = document.indexOf(source, cursor)
			if (position < 0) {
				throw new Error(`Unable to locate executable fence ${index + 1} in the guide source`)
			}
			const line = document.slice(0, position).split(/\r\n|\n/u).length
			const path = join(directory, `fence-${String(index + 1).padStart(2, '0')}.ts`)
			return {
				cursor: position + source.length,
				modules: [...previous.modules, { ordinal: index + 1, line, path, source }],
			}
		},
		{ cursor: 0, modules: [] },
	).modules
}

/**
 * Attributes one compiler diagnostic to the fences it reads against.
 *
 * @param modules - Every fence the compile covered
 * @param diagnostic - The diagnostic to attribute
 * @param root - The directory the compiler printed its paths relative to
 * @returns The fence whose module the diagnostic names, or the guide's first fence when it
 *   names an imported source instead, or names no file at all
 *
 * @remarks
 * One compile covers every fence, so the compiler names the file at fault and not the fence
 * that reached it. A diagnostic in an imported source, or one naming no file, therefore
 * attributes to the first fence, and the location the formatter appends names the real file and
 * point.
 */
export function attributeGuideFences(
	modules: readonly GuideFenceModule[],
	diagnostic: Diagnostic,
	root: string,
): readonly GuideFenceModule[] {
	const named = diagnostic.path
	const file = named === undefined ? undefined : resolve(root, named)
	const owners = modules.filter((fence) => resolve(fence.path) === file)
	return owners.length > 0 ? owners : modules.slice(0, 1)
}

/**
 * Formats one executable-fence compiler diagnostic with guide provenance.
 *
 * @param diagnostic - The compiler diagnostic
 * @param fence - The fence being read
 * @param root - The package root used to shorten imported-source locations
 * @returns A stable diagnostic naming the fence ordinal and guide source line
 */
export function formatGuideFenceDiagnostic(
	diagnostic: Diagnostic,
	fence: GuideFenceModule,
	root: string,
): string {
	const point = diagnostic.range?.start
	if (diagnostic.path !== undefined && point !== undefined) {
		const file = resolve(root, diagnostic.path)
		const line = fence.line + (file === resolve(fence.path) ? point.line : 0)
		const location = ` [${relative(root, file)}:${point.line + 1}:${point.character + 1}]`
		return `Fence ${fence.ordinal} (guide line ${line})${location}: ${diagnostic.message}`
	}
	return `Fence ${fence.ordinal} (guide line ${fence.line}): ${diagnostic.message}`
}

/**
 * Compiles every Guide-extracted TypeScript fence as a standalone module.
 *
 * @param config - The package TypeScript configuration
 * @param document - The complete guide text
 * @param fences - Verbatim bodies returned by `Guide.patterns()`
 *
 * @throws Thrown when the guide carries no executable fence, or when the compiler reported a
 *   diagnostic against any fence.
 *
 * @remarks
 * Every fence carries its own `export {}`, so each is its own module and one compile covers them
 * all. The scratch project maps the published `@orkestrel/database` specifiers onto this
 * package's own entry barrels, beside the aliases the caller's project already declares.
 */
export function checkGuideFences(
	config: string,
	document: string,
	fences: readonly string[],
): void {
	if (fences.length === 0) throw new Error('The database guide has no executable TypeScript fences')
	const configPath = resolve(config)
	const root = dirname(configPath)
	const temp = join(root, 'tmp')
	mkdirSync(temp, { recursive: true })
	const scratch = createScratch({ parent: temp, prefix: 'database-guide-' })
	try {
		const modules = locateGuideFences(document, fences, scratch.path)
		for (const fence of modules) {
			scratch.write(relative(scratch.path, fence.path), `${fence.source}\nexport {}\n`)
		}
		const aliases = {
			...readProjectAliases(configPath),
			'@orkestrel/database': [join(root, 'src/core/index.ts')],
			'@orkestrel/database/browser': [join(root, 'src/browser/index.ts')],
			'@orkestrel/database/server': [join(root, 'src/server/index.ts')],
		}
		const reported = readProjectDiagnostics(
			configPath,
			modules.map((fence) => fence.path),
			aliases,
		)
		const messages: string[] = []
		for (const diagnostic of reported) {
			for (const fence of attributeGuideFences(modules, diagnostic, root)) {
				messages.push(formatGuideFenceDiagnostic(diagnostic, fence, root))
			}
		}
		if (messages.length > 0) {
			throw new Error(`Guide TypeScript fences failed:\n${messages.join('\n')}`)
		}
	} finally {
		scratch.destroy()
	}
}

/**
 * Resolves the public Guide surface reachable from each TypeScript entry barrel.
 *
 * @param config - The TypeScript config governing the entries
 * @param entries - Absolute or config-relative source entry paths
 * @returns A stable readonly mapping from each entry path to its sorted surface
 *
 * @throws Thrown when an entry is missing, when the compiler reported a diagnostic against the
 *   entry graph's own sources, or when an export is a form the Guide surface has no keyword for.
 *
 * @remarks
 * The compiler proves the graph and the parser reads it: a colliding `export *`, a missing
 * re-export, and a type fault each fail the compile, so the walk that follows reads a graph the
 * compiler already accepted. One name reached through two `export *` paths from one declaration
 * is one symbol, and one name carrying several supported declarations is one symbol per keyword.
 */
export function deriveEntrySurfaces(
	config: string,
	entries: readonly string[],
): ReadonlyMap<string, readonly SurfaceSymbol[]> {
	const configPath = resolve(config)
	const root = dirname(configPath)
	const files: string[] = []
	for (const entry of entries) {
		const path = resolve(root, entry)
		if (statSync(path, { throwIfNoEntry: false })?.isFile() !== true) {
			throw new Error(`Missing TypeScript entry '${entry}'`)
		}
		files.push(path)
	}
	checkEntryDiagnostics(configPath, files)
	const surfaces = new Map<string, readonly SurfaceSymbol[]>()
	for (const [index, entry] of entries.entries()) {
		const path = files[index]
		if (path === undefined) throw new Error(`Missing TypeScript entry '${entry}'`)
		const shaped = shapeEntrySymbols(path, entry, new Set<string>())
		const unique = new Map(shaped.map((symbol) => [computeSymbolKey(symbol), symbol]))
		surfaces.set(
			entry,
			[...unique.values()].sort((left, right) => {
				const name = left.name.localeCompare(right.name)
				return name === 0 ? left.keyword.localeCompare(right.keyword) : name
			}),
		)
	}
	return surfaces
}

/**
 * Creates a real source-backed temporary TypeScript project.
 *
 * @param files - Project-relative source paths and their contents
 * @returns Its owned scratch directory and config path
 */
export function tempTypeScriptProject(files: Readonly<Record<string, string>>): {
	readonly scratch: ScratchInterface
	readonly config: string
} {
	const scratch = createScratch({
		prefix: 'database-typescript-',
		files: {
			'tsconfig.json': JSON.stringify({
				compilerOptions: {
					strict: true,
					target: 'ESNext',
					module: 'ESNext',
					moduleResolution: 'bundler',
					noEmit: true,
				},
				include: ['src/**/*.ts'],
			}),
			...files,
		},
	})
	return {
		scratch,
		config: join(scratch.path, 'tsconfig.json'),
	}
}

/**
 * Wraps a real native-transaction driver and replaces only a rejected native
 * transaction's reason after the backend has completed its own rollback.
 *
 * @param driver - The real driver whose required primitives and transaction run
 * @param replacement - The post-rollback rejection reason to expose
 * @returns A required-primitive delegate with the one rejection seam
 */
export function replaceTransactionFailure(
	driver: DriverInterface,
	replacement: unknown,
): DriverInterface {
	const native = driver.transaction
	if (native === undefined) throw new Error('Expected a native transaction driver')
	const transact = native.bind(driver)
	return {
		open: (schema) => driver.open(schema),
		close: () => driver.close(),
		read: driver.read.bind(driver),
		write: driver.write.bind(driver),
		insert: driver.insert.bind(driver),
		delete: driver.delete.bind(driver),
		keys: (table) => driver.keys(table),
		scan: (table) => driver.scan(table),
		clear: (table) => driver.clear(table),
		async transaction(scope) {
			try {
				return await transact(scope)
			} catch {
				throw replacement
			}
		},
	}
}

// A fresh on-disk database path under the OS temp dir, with a `cleanup` thunk
// that removes its directory. Used by tests that need real file persistence
// across a close / reopen. Call `cleanup` in `afterEach` so no temp file leaks
// (see `.claude/rules/tests.md` § Shared test infrastructure).
export function tempDatabasePath(): { readonly path: string; readonly cleanup: () => void } {
	const scratch = createScratch({ prefix: 'database-json-' })
	return {
		path: join(scratch.path, 'database.json'),
		cleanup: () => scratch.destroy(),
	}
}

/**
 * Reads a SQLite file's change counter, header bytes 24 to 27, which each commit under a
 * rollback journal moves by one.
 *
 * @param path - The database file
 * @returns The counter, a big-endian 32-bit integer
 */
export function readChangeCounter(path: string): number {
	return readFileSync(path).readUInt32BE(24)
}

/**
 * Declares the portable schema matching the real foreign-key fixture tables.
 */
export const FOREIGN_KEY_SCHEMA: readonly TableSchema[] = Object.freeze([
	{
		name: 'parents',
		primary: 'id',
		columns: [{ name: 'id', storage: 'text', optional: false, nullable: false }],
		indexes: [],
	},
	{
		name: 'children',
		primary: 'id',
		columns: [
			{ name: 'id', storage: 'text', optional: false, nullable: false },
			{ name: 'parent', storage: 'text', optional: false, nullable: false },
		],
		indexes: [],
	},
])

/**
 * Creates and opens a real SQLite driver over tables carrying a native foreign key.
 *
 * @param references - The driver's foreign-key enforcement option, or `undefined`
 *   to preserve the upstream default
 * @returns The open driver and its temporary-directory cleanup
 */
export async function createForeignKeyFixture(
	references: boolean | undefined,
): Promise<{ readonly driver: DriverInterface; readonly cleanup: () => void }> {
	const storage = tempDatabasePath()
	const database = createSQLiteDatabase({ path: storage.path })
	try {
		database.connect()
		database.execute('CREATE TABLE "parents" ("id" TEXT NOT NULL, PRIMARY KEY ("id"))')
		database.execute(
			'CREATE TABLE "children" ("id" TEXT NOT NULL, "parent" TEXT NOT NULL, PRIMARY KEY ("id"), FOREIGN KEY ("parent") REFERENCES "parents" ("id"))',
		)
	} finally {
		database.close()
	}
	const driver =
		references === undefined
			? createSQLiteDriver({ path: storage.path })
			: createSQLiteDriver({ path: storage.path, references })
	try {
		await driver.open(FOREIGN_KEY_SCHEMA)
		return { driver, cleanup: storage.cleanup }
	} catch (error) {
		await driver.close().catch(() => {})
		storage.cleanup()
		throw error
	}
}

/**
 * Builds the shared driver-conformance schema the JSON `DriverInterface` battery
 * runs against (see `.claude/rules/tests.md` § Shared test infrastructure) — a
 * `users` table carrying one of each codec-relevant
 * column type (text, `integer`, `boolean`, a nullable `json`) and a `posts` table
 * keyed by a non-`id` primary column (`slug`), so the driver test proves the CRUD /
 * key-order / batch / codec contract.
 *
 * @param options - `indexes` parameterizes the `users` table's secondary index set
 *   (each inner array is one index's column list); defaults to `[['name']]`. The
 *   `posts` table is always unindexed.
 * @returns The two-table schema (`users` + `posts`)
 */
export function driverSchema(options?: {
	indexes?: ReadonlyArray<readonly string[]>
}): readonly TableSchema[] {
	return [
		{
			name: 'users',
			primary: 'id',
			columns: [
				{ name: 'id', storage: 'text', optional: false, nullable: false },
				{ name: 'name', storage: 'text', optional: false, nullable: false },
				{ name: 'age', storage: 'integer', optional: false, nullable: false },
				{ name: 'active', storage: 'boolean', optional: false, nullable: false },
				{ name: 'meta', storage: 'json', optional: true, nullable: true },
			],
			indexes: options?.indexes ?? [['name']],
		},
		{
			name: 'posts',
			primary: 'slug',
			columns: [
				{ name: 'slug', storage: 'text', optional: false, nullable: false },
				{ name: 'title', storage: 'text', optional: false, nullable: false },
			],
			indexes: [],
		},
	]
}

// This workspace's root.
export const WORKSPACE_ROOT = fileURLToPath(resolveRoot(import.meta))

// Guide fence coordinates used by the setup proof.
export const GUIDE_LINES = [
	'# The database guide',
	'',
	'```ts',
	'const first: number = 1',
	'```',
	'',
	'```ts',
	'const second: number = 1',
	'```',
	'',
]
export const GUIDE = GUIDE_LINES.join('\n')
export const FIRST_FENCE = 'const first: number = 1\n'
export const SECOND_FENCE = 'const second: number = 1\n'
export const BROKEN_FENCE = "const second: number = 'text'\n"

// Schema for the transaction wrapper proof.
export const TRANSACTION_SCHEMA: readonly TableSchema[] = [
	{
		name: 'users',
		primary: 'id',
		columns: [{ name: 'id', storage: 'text', optional: false, nullable: false }],
		indexes: [],
	},
]

/** Describes a temporary project and its parsed module. */
export interface EntryModuleInterface {
	readonly parsed: ParsedModule
	readonly scratch: ScratchInterface
}

/** Creates a real temporary project and parse one of its modules off disk. */
export function readEntryModule(
	files: Readonly<Record<string, string>>,
	entry: string,
): EntryModuleInterface {
	const project = tempTypeScriptProject(files)
	const path = join(project.scratch.path, entry)
	return {
		parsed: readModuleStatements(path),
		scratch: project.scratch,
	}
}

/** Reads one module's named-export statements, in source order. */
export function readNamedExports(
	statements: readonly ESTree.Statement[],
): readonly ESTree.ExportNamedDeclaration[] {
	const named: ESTree.ExportNamedDeclaration[] = []
	for (const statement of statements) {
		if (statement.type === 'ExportNamedDeclaration') named.push(statement)
	}
	return named
}

/** Compiles one real source file at a project root and return what the compiler reported. */
export function readDiagnostics(source: string): {
	readonly diagnostics: readonly Diagnostic[]
	readonly path: string
	readonly root: string
	readonly scratch: ScratchInterface
} {
	const project = tempTypeScriptProject({ 'index.ts': source })
	const root = project.scratch.path
	const path = join(root, 'index.ts')
	return {
		diagnostics: readProjectDiagnostics(project.config, [path], {}),
		path,
		root,
		scratch: project.scratch,
	}
}

/** Probes the host's temporary-directory parent through a helper that reports its own path. */
export function readScratchParent(): string {
	const storage = tempDatabasePath()
	const parent = dirname(dirname(storage.path))
	storage.cleanup()
	return parent
}

/** Lists the scratch directories a prefix owns under a probed parent. */
export function readScratchNames(parent: string, prefix: string): readonly string[] {
	return readdirSync(parent).filter((name) => name.startsWith(prefix))
}

export const JSON_SCHEMA = driverSchema()

/** Registers a temporary database path for teardown. */
export function databasePath(teardown: TeardownInterface): string {
	const { path, cleanup } = tempDatabasePath()
	teardown.add(cleanup)
	return path
}

/** Describes the on-disk JSON fixture bound for a test. */
export interface JSONTestStorage {
	readonly driver: JSONDriver
	readonly path: string
	readonly cleanup: () => void
}

export const SQLITE_SCHEMA = driverSchema({ indexes: [['name'], ['age', 'name']] })
export const USERS_SQL =
	'CREATE TABLE "users" (' +
	'"id" TEXT NOT NULL, "name" TEXT NOT NULL, "age" INTEGER NOT NULL, ' +
	'"active" INTEGER NOT NULL, "meta" TEXT, PRIMARY KEY ("id"))'
export const POSTS_SQL =
	'CREATE TABLE "posts" ("slug" TEXT NOT NULL, "title" TEXT NOT NULL, PRIMARY KEY ("slug"))'

export type SQLiteDriver = ReturnType<typeof createSQLiteDriver>

export async function rejectPhysicalOpen(
	statements: readonly string[],
	schema: readonly TableSchema[] = SQLITE_SCHEMA,
): Promise<readonly [unknown, unknown]> {
	const temp = tempDatabasePath()
	const native = createSQLiteDatabase({ path: temp.path })
	const target = createSQLiteDriver({ path: temp.path })
	try {
		native.connect()
		for (const statement of statements) native.execute(statement)
		native.close()
		const opened = await target.open(schema).catch((caught: unknown) => caught)
		const after = await target.keys(schema[0]?.name ?? 'missing').catch((caught: unknown) => caught)
		return [opened, after]
	} finally {
		native.close()
		await target.close()
		temp.cleanup()
	}
}

export async function computeSQLiteAggregate(
	target: SQLiteDriver,
	operation: AggregateOperation,
	column: FieldPath,
	input: QueryInput,
): Promise<number | undefined> {
	return readPlannedAggregate(target, 'users', input, { operation, column })
}

export async function collectEngineRows(
	target: DriverInterface,
	input: QueryInput,
): Promise<readonly Row[]> {
	return applyQuery(await collect(target.scan('users')), input)
}

export async function collectSQLiteIds(
	target: SQLiteDriver,
	input: QueryInput,
): Promise<readonly string[]> {
	const rows = await readPlannedRows(target, 'users', input)
	return rows.map((row) => String(row.id)).sort()
}

export async function collectExpectedIds(
	target: DriverInterface,
	input: QueryInput,
): Promise<readonly string[]> {
	return (await collectEngineRows(target, input)).map((row) => String(row.id)).sort()
}

export async function collectSQLiteRecords(
	target: SQLiteDriver,
	table: string,
	input: QueryInput,
): Promise<readonly Row[]> {
	return readPlannedRows(target, table, input)
}

export const USERS = {
	id: stringShape(),
	name: stringShape(),
	age: integerShape(),
	score: numberShape(),
	active: booleanShape(),
	bio: optionalShape(stringShape()),
	meta: jsonShape(),
	rank: optionalShape(integerShape()),
}

export type UserRow = RowOf<typeof USERS>

// Mixed-case + non-ASCII names, boundary ages (0, negative, 17/18, 65, a large
// value), an OPTIONAL `bio` (absent on several rows rather than explicit
// null — SQLite's decodeRow omits a NULL column on read-back, so an absent
// field is the shape that round-trips identically on both backends), a
// nested `meta` json value, and an OPTIONAL `rank` (indexed on the browser
// side, absent on several rows — the lossy-pushdown reproduction).
export const ROWS: readonly UserRow[] = [
	{
		id: 'u1',
		name: 'Ada',
		age: 36,
		score: 91.5,
		active: true,
		bio: 'Computer science pioneer',
		meta: { tags: ['math', 'logic'], info: { level: 9, ok: true } },
		rank: 10,
	},
	{
		id: 'u2',
		name: 'ada',
		age: 0,
		score: 0,
		active: false,
		meta: { tags: [], info: { level: 0, ok: false } },
	},
	{
		id: 'u3',
		name: 'ÄPFEL',
		age: -5,
		score: -2.5,
		active: true,
		bio: 'Apples in German',
		meta: { tags: ['fruit'], info: { level: 3, ok: true } },
		rank: 5,
	},
	{
		id: 'u4',
		name: 'bob',
		age: 17,
		score: 50,
		active: false,
		meta: { tags: ['x'], info: { level: 1, ok: false } },
	},
	{
		id: 'u5',
		name: 'Grace',
		age: 18,
		score: 77.7,
		active: true,
		bio: 'Compiler pioneer',
		meta: { tags: ['compiler', 'math'], info: { level: 5, ok: true } },
		rank: 20,
	},
	{
		id: 'u6',
		name: 'Edsger',
		age: 65,
		score: 100,
		active: false,
		meta: { tags: [], info: { level: 10, ok: true } },
	},
	{
		id: 'u7',
		name: 'Marie',
		age: 1000000,
		score: 1e9,
		active: true,
		bio: 'Large age case',
		meta: { tags: ['big'], info: { level: 2, ok: false } },
		rank: 1,
	},
	// Non-BMP parity fixture (AGENTS/audit FIX 1 + FIX 8): `u8`'s name starts
	// with a SUPPLEMENTARY-plane character (U+1F600, encoded as the UTF-16
	// surrogate pair 😀 — lead surrogate 0xD83D), `u9`'s starts with
	// a single BMP PRIVATE-USE character (U+E050 — code unit 0xE050). Ordered
	// by Unicode CODE POINT (SQLite's default BINARY collation), u8 (U+1F600)
	// sorts ABOVE u9 (U+E050); ordered by UTF-16 CODE UNIT (the core engine's
	// `compareValues`, using JS `<`), u8's lead surrogate (0xD83D = 55357) is
	// NUMERICALLY LESS than u9's single code unit (0xE050 = 57424), so u8
	// sorts BELOW u9 — the exact divergence `matchesConditionExactly` / `matchesOrderExactly`
	// now refine `text` ranges/order to avoid (FIX 1).
	{
		id: 'u8',
		name: '\u{1F600}-user',
		age: 40,
		score: 12.5,
		active: true,
		meta: { tags: ['emoji'], info: { level: 4, ok: true } },
	},
	{
		id: 'u9',
		name: '-zzz',
		age: 41,
		score: 13.5,
		active: false,
		meta: { tags: ['private-use'], info: { level: 6, ok: false } },
	},
]

export const INDEXES: IndexMap = { users: [['age'], ['name'], ['rank']] }

export function memoryDatabase(): DatabaseInterface<{ readonly users: typeof USERS }> {
	return createDatabase({
		driver: createInMemoryDriver(),
		tables: { users: USERS },
		indexes: INDEXES,
	})
}

export function sqliteDatabase(): DatabaseInterface<{ readonly users: typeof USERS }> {
	return createDatabase({
		driver: createSQLiteDriver({ path: ':memory:' }),
		tables: { users: USERS },
		indexes: INDEXES,
	})
}

export type UsersTable = TableInterface<UserRow>

export function sortById(rows: readonly UserRow[]): readonly UserRow[] {
	return [...rows].sort((left, right) => left.id.localeCompare(right.id))
}

// A row-returning case: `ordered` distinguishes an order-sensitive comparison
// (compare arrays exactly) from an order-insensitive one (sort by `id` first).
export interface RowCase {
	readonly name: string
	readonly ordered?: boolean
	// The ids SQLite returns under its binary text order, for a case the text-order exemption names.
	readonly binary?: readonly string[]
	execute(users: UsersTable): Promise<readonly UserRow[]>
}

// A scalar-returning case (count / an aggregate) — compared directly.
export interface ScalarCase {
	readonly name: string
	// The value SQLite returns under its binary text order, for a case the text-order exemption names.
	readonly binary?: number
	execute(users: UsersTable): Promise<number | undefined>
}

export const ROW_CASES: readonly RowCase[] = [
	// ── All 15 clause operators (each its own case) ──────────────────────
	{
		name: 'equals',
		execute: (users) =>
			users
				.query()
				.condition({ column: 'age', operator: 'equals', values: [36], connector: 'and' })
				.collect(),
	},
	{
		name: 'not',
		execute: (users) =>
			users
				.query()
				.condition({ column: 'active', operator: 'not', values: [true], connector: 'and' })
				.collect(),
	},
	{
		name: 'above',
		execute: (users) =>
			users
				.query()
				.condition({ column: 'age', operator: 'above', values: [18], connector: 'and' })
				.collect(),
	},
	{
		name: 'below',
		execute: (users) =>
			users
				.query()
				.condition({ column: 'age', operator: 'below', values: [18], connector: 'and' })
				.collect(),
	},
	{
		name: 'from',
		execute: (users) =>
			users
				.query()
				.condition({ column: 'age', operator: 'from', values: [18], connector: 'and' })
				.collect(),
	},
	{
		name: 'to',
		execute: (users) =>
			users
				.query()
				.condition({ column: 'age', operator: 'to', values: [18], connector: 'and' })
				.collect(),
	},
	{
		name: 'between',
		execute: (users) =>
			users
				.query()
				.condition({ column: 'age', operator: 'between', values: [0, 36], connector: 'and' })
				.collect(),
	},
	{
		name: 'like',
		execute: (users) =>
			users
				.query()
				.condition({ column: 'name', operator: 'like', values: ['%a%'], connector: 'and' })
				.collect(),
	},
	{
		name: 'glob',
		execute: (users) =>
			users
				.query()
				.condition({ column: 'name', operator: 'glob', values: ['[A-Z]*'], connector: 'and' })
				.collect(),
	},
	{
		name: 'starts',
		execute: (users) =>
			users
				.query()
				.condition({ column: 'name', operator: 'starts', values: ['A'], connector: 'and' })
				.collect(),
	},
	{
		name: 'ends',
		execute: (users) =>
			users
				.query()
				.condition({ column: 'name', operator: 'ends', values: ['e'], connector: 'and' })
				.collect(),
	},
	{
		name: 'any',
		execute: (users) =>
			users
				.query()
				.condition({
					column: 'name',
					operator: 'any',
					values: ['Ada', 'Grace', 'nope'],
					connector: 'and',
				})
				.collect(),
	},
	{
		name: 'none',
		execute: (users) =>
			users
				.query()
				.condition({ column: 'name', operator: 'none', values: ['Ada', 'Grace'], connector: 'and' })
				.collect(),
	},
	{
		name: 'absent (rank)',
		execute: (users) =>
			users
				.query()
				.condition({ column: 'rank', operator: 'absent', values: [], connector: 'and' })
				.collect(),
	},
	{
		name: 'present (rank)',
		execute: (users) =>
			users
				.query()
				.condition({ column: 'rank', operator: 'present', values: [], connector: 'and' })
				.collect(),
	},

	// ── starts/ends case-sensitivity ─────────────────────────────────────
	{
		name: "starts('ada') case variation",
		execute: (users) =>
			users
				.query()
				.condition({ column: 'name', operator: 'starts', values: ['ada'], connector: 'and' })
				.collect(),
	},
	{
		name: "starts('Ada') case variation",
		execute: (users) =>
			users
				.query()
				.condition({ column: 'name', operator: 'starts', values: ['Ada'], connector: 'and' })
				.collect(),
	},
	{
		name: "ends('a') case variation",
		execute: (users) =>
			users
				.query()
				.condition({ column: 'name', operator: 'ends', values: ['a'], connector: 'and' })
				.collect(),
	},
	{
		name: "ends('A') case variation",
		execute: (users) =>
			users
				.query()
				.condition({ column: 'name', operator: 'ends', values: ['A'], connector: 'and' })
				.collect(),
	},
	{
		name: "starts('') matches every row",
		execute: (users) =>
			users
				.query()
				.condition({ column: 'name', operator: 'starts', values: [''], connector: 'and' })
				.collect(),
	},
	{
		name: "ends('') matches every row",
		execute: (users) =>
			users
				.query()
				.condition({ column: 'name', operator: 'ends', values: [''], connector: 'and' })
				.collect(),
	},

	// ── non-ASCII like, bracket glob, non-string cells ───────────────────
	{
		name: "like non-ASCII pattern 'äpfel%'",
		execute: (users) =>
			users
				.query()
				.condition({ column: 'name', operator: 'like', values: ['äpfel%'], connector: 'and' })
				.collect(),
	},
	{
		name: "glob '[a-z]' bracket pattern (engine-literal semantics)",
		execute: (users) =>
			users
				.query()
				.condition({ column: 'name', operator: 'glob', values: ['[a-z]*'], connector: 'and' })
				.collect(),
	},

	// ── any([]) / none([]) / mixed lists / deep json equals ─────────────
	{
		name: 'any([]) matches nothing',
		execute: (users) =>
			users
				.query()
				.condition({ column: 'name', operator: 'any', values: [], connector: 'and' })
				.collect(),
	},
	{
		name: 'none([]) matches everything',
		execute: (users) =>
			users
				.query()
				.condition({ column: 'name', operator: 'none', values: [], connector: 'and' })
				.collect(),
	},
	{
		name: 'equals a deep matching json operand',
		execute: (users) =>
			users
				.query()
				.condition({
					column: 'meta',
					operator: 'equals',
					values: [{ tags: ['math', 'logic'], info: { level: 9, ok: true } }],
					connector: 'and',
				})
				.collect(),
	},
	{
		name: 'equals a deep non-matching json operand (different nested shape)',
		execute: (users) =>
			users
				.query()
				.condition({
					column: 'meta',
					operator: 'equals',
					values: [{ tags: ['math', 'logic'], info: { level: 9, ok: false } }],
					connector: 'and',
				})
				.collect(),
	},
	{
		name: 'not a deep json operand',
		execute: (users) =>
			users
				.query()
				.condition({
					column: 'meta',
					operator: 'not',
					values: [{ tags: [], info: { level: 0, ok: false } }],
					connector: 'and',
				})
				.collect(),
	},

	// ── range operators over the INDEXED optional `rank` column, some rows absent ──
	{
		name: 'rank below (with absent rows)',
		execute: (users) =>
			users
				.query()
				.condition({ column: 'rank', operator: 'below', values: [10], connector: 'and' })
				.collect(),
	},
	{
		name: 'rank to (with absent rows)',
		execute: (users) =>
			users
				.query()
				.condition({ column: 'rank', operator: 'to', values: [10], connector: 'and' })
				.collect(),
	},
	{
		name: 'rank from (with absent rows)',
		execute: (users) =>
			users
				.query()
				.condition({ column: 'rank', operator: 'from', values: [5], connector: 'and' })
				.collect(),
	},
	{
		name: 'rank above (with absent rows)',
		execute: (users) =>
			users
				.query()
				.condition({ column: 'rank', operator: 'above', values: [5], connector: 'and' })
				.collect(),
	},
	{
		name: 'rank between (with absent rows)',
		execute: (users) =>
			users
				.query()
				.condition({ column: 'rank', operator: 'between', values: [1, 10], connector: 'and' })
				.collect(),
	},

	// ── between reversed bounds ───────────────────────────────────────────
	{
		name: 'between reversed bounds is empty, never throws',
		execute: (users) =>
			users
				.query()
				.condition({ column: 'age', operator: 'between', values: [36, 0], connector: 'and' })
				.collect(),
	},

	// ── the text-order exemption: code point vs. code unit ──
	// The threshold sits between u8's lead surrogate (0xD83D) and its code point (U+1F600):
	// the core puts u8 below it and SQLite's binary order puts it above. Each case names the
	// ids SQLite returns.
	{
		name: 'above on non-BMP text (name) — code point vs. code unit divergence',
		binary: ['u8', 'u9'],
		execute: (users) =>
			users
				.query()
				.condition({ column: 'name', operator: 'above', values: [''], connector: 'and' })
				.collect(),
	},
	{
		name: 'below on non-BMP text (name) — code point vs. code unit divergence',
		binary: ['u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7'],
		execute: (users) =>
			users
				.query()
				.condition({ column: 'name', operator: 'below', values: [''], connector: 'and' })
				.collect(),
	},
	{
		name: 'from on non-BMP text (name) — code point vs. code unit divergence',
		binary: ['u8', 'u9'],
		execute: (users) =>
			users
				.query()
				.condition({ column: 'name', operator: 'from', values: [''], connector: 'and' })
				.collect(),
	},
	{
		name: 'to on non-BMP text (name) — code point vs. code unit divergence',
		binary: ['u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7'],
		execute: (users) =>
			users
				.query()
				.condition({ column: 'name', operator: 'to', values: [''], connector: 'and' })
				.collect(),
	},
	{
		name: 'between on non-BMP text (name) — code point vs. code unit divergence',
		binary: [],
		execute: (users) =>
			users
				.query()
				.condition({
					column: 'name',
					operator: 'between',
					values: ['\u{10000}', ''],
					connector: 'and',
				})
				.collect(),
	},

	// ── ordering ──────────────────────────────────────────────────────────
	{
		name: 'ascending on text (name)',
		binary: ['u1', 'u6', 'u5', 'u7', 'u2', 'u4', 'u3', 'u9', 'u8'],
		ordered: true,
		execute: (users) => users.query().order({ column: 'name', direction: 'ascending' }).collect(),
	},
	{
		name: 'descending on text (name)',
		binary: ['u8', 'u9', 'u3', 'u4', 'u2', 'u7', 'u5', 'u6', 'u1'],
		ordered: true,
		execute: (users) => users.query().order({ column: 'name', direction: 'descending' }).collect(),
	},
	{
		name: 'ascending on non-BMP text (name) with limit — code point vs. code unit divergence',
		ordered: true,
		execute: (users) =>
			users.query().order({ column: 'name', direction: 'ascending' }).limit(4).collect(),
	},
	{
		name: 'descending on non-BMP text (name) with limit — code point vs. code unit divergence',
		binary: ['u8', 'u9', 'u3', 'u4'],
		ordered: true,
		execute: (users) =>
			users.query().order({ column: 'name', direction: 'descending' }).limit(4).collect(),
	},
	{
		name: 'ascending on integer (age)',
		ordered: true,
		execute: (users) => users.query().order({ column: 'age', direction: 'ascending' }).collect(),
	},
	{
		name: 'descending on integer (age)',
		ordered: true,
		execute: (users) => users.query().order({ column: 'age', direction: 'descending' }).collect(),
	},
	{
		name: 'ascending on boolean (active)',
		ordered: true,
		execute: (users) => users.query().order({ column: 'active', direction: 'ascending' }).collect(),
	},
	{
		name: 'descending on boolean (active)',
		ordered: true,
		execute: (users) =>
			users.query().order({ column: 'active', direction: 'descending' }).collect(),
	},
	{
		name: 'ascending on the json column (meta)',
		ordered: true,
		execute: (users) => users.query().order({ column: 'meta', direction: 'ascending' }).collect(),
	},
	{
		name: 'multi-term order (active then age)',
		ordered: true,
		execute: (users) =>
			users
				.query()
				.order({ column: 'active', direction: 'ascending' })
				.order({ column: 'age', direction: 'ascending' })
				.collect(),
	},
	{
		name: 'order + limit + offset paging',
		ordered: true,
		execute: (users) =>
			users.query().order({ column: 'age', direction: 'ascending' }).offset(2).limit(3).collect(),
	},

	// ── stream() with conditions + offset + limit, order-insensitive ─────
	{
		name: 'stream with conditions + offset + limit',
		execute: async (users) => {
			const collected: UserRow[] = []
			for await (const row of users
				.query()
				.condition({ column: 'active', operator: 'equals', values: [true], connector: 'and' })
				.offset(1)
				.limit(2)
				.stream()) {
				collected.push(row)
			}
			return collected
		},
	},

	// ── records() with a prebuilt QueryInput ────────────────────────────────
	{
		name: 'records() with a prebuilt QueryInput',
		ordered: true,
		execute: (users) => {
			const input: QueryInput = {
				conditions: [{ column: 'active', operator: 'equals', values: [true], connector: 'and' }],
				order: [{ column: 'age', direction: 'ascending' }],
			}
			return users.records(input)
		},
	},
]

export const SCALAR_CASES: readonly ScalarCase[] = [
	{ name: 'aggregate count (age, no conditions)', execute: (users) => users.query().count() },
	{
		name: 'aggregate sum (age, no conditions)',
		execute: (users) => users.query().aggregate('sum', 'age'),
	},
	{
		name: 'aggregate average (age, no conditions)',
		execute: (users) => users.query().aggregate('average', 'age'),
	},
	{
		name: 'aggregate minimum (age, no conditions)',
		execute: (users) => users.query().aggregate('minimum', 'age'),
	},
	{
		name: 'aggregate maximum (age, no conditions)',
		execute: (users) => users.query().aggregate('maximum', 'age'),
	},
	{
		name: 'aggregate sum (score, filtered by active)',
		execute: (users) =>
			users
				.query()
				.condition({ column: 'active', operator: 'equals', values: [true], connector: 'and' })
				.aggregate('sum', 'score'),
	},
	{
		name: 'aggregate average (score, filtered by active)',
		execute: (users) =>
			users
				.query()
				.condition({ column: 'active', operator: 'equals', values: [true], connector: 'and' })
				.aggregate('average', 'score'),
	},
	{
		name: 'aggregate sum over the TEXT name column (parseNumber semantics)',
		execute: (users) => users.query().aggregate('sum', 'name'),
	},
	{
		name: 'aggregate count over zero matching rows',
		execute: (users) =>
			users
				.query()
				.condition({ column: 'age', operator: 'above', values: [1e9], connector: 'and' })
				.count(),
	},
	{
		name: 'aggregate sum over zero matching rows',
		execute: (users) =>
			users
				.query()
				.condition({ column: 'age', operator: 'above', values: [1e9], connector: 'and' })
				.aggregate('sum', 'age'),
	},
	{
		name: 'rank count over a from-filtered range (indexed optional column)',
		execute: (users) =>
			users
				.query()
				.condition({ column: 'rank', operator: 'from', values: [5], connector: 'and' })
				.count(),
	},
	{
		name: 'count over a non-BMP text (name) range — code point vs. code unit divergence',
		binary: 2,
		execute: (users) =>
			users
				.query()
				.condition({ column: 'name', operator: 'above', values: [''], connector: 'and' })
				.count(),
	},
]

export const COMPILER_SCHEMA: TableSchema = {
	name: 'users',
	primary: 'id',
	columns: [
		{ name: 'id', storage: 'text', optional: false, nullable: false },
		{ name: 'name', storage: 'text', optional: false, nullable: false },
		{ name: 'age', storage: 'integer', optional: false, nullable: false },
		{ name: 'active', storage: 'boolean', optional: false, nullable: false },
		{ name: 'meta', storage: 'json', optional: false, nullable: true },
	],
	indexes: [],
}

export function compile(input: QueryInput): {
	readonly sql: string
	readonly parameters: readonly unknown[]
} {
	const result = compileQuerySQL(input, COMPILER_SCHEMA)
	return { sql: result.sql, parameters: result.parameters }
}

export const BOOLEAN: ColumnSchema = {
	name: 'value',
	storage: 'boolean',
	optional: false,
	nullable: false,
}
export const JSON_COLUMN: ColumnSchema = {
	name: 'value',
	storage: 'json',
	optional: false,
	nullable: false,
}
export const INTEGER: ColumnSchema = {
	name: 'value',
	storage: 'integer',
	optional: false,
	nullable: false,
}
export const REAL: ColumnSchema = {
	name: 'value',
	storage: 'real',
	optional: false,
	nullable: false,
}
export const TEXT: ColumnSchema = {
	name: 'value',
	storage: 'text',
	optional: false,
	nullable: false,
}
export const BLOB: ColumnSchema = {
	name: 'value',
	storage: 'blob',
	optional: false,
	nullable: false,
}

export const CODEC_SCHEMA: TableSchema = {
	name: 'users',
	primary: 'id',
	columns: [
		{ name: 'id', storage: 'text', optional: false, nullable: false },
		{ name: 'name', storage: 'text', optional: false, nullable: false },
		{ name: 'age', storage: 'integer', optional: false, nullable: false },
		{ name: 'active', storage: 'boolean', optional: false, nullable: false },
		{ name: 'meta', storage: 'json', optional: false, nullable: true },
	],
	indexes: [],
}

export const CONDITION_SCHEMA: TableSchema = {
	name: 'users',
	primary: 'id',
	columns: [
		{ name: 'id', storage: 'text', optional: false, nullable: false },
		{ name: 'name', storage: 'text', optional: false, nullable: false },
		{ name: 'age', storage: 'integer', optional: false, nullable: true },
		{ name: 'active', storage: 'boolean', optional: false, nullable: true },
		{ name: 'meta', storage: 'json', optional: false, nullable: true },
	],
	indexes: [],
}

export const ORDER_SCHEMA: TableSchema = {
	name: 'users',
	primary: 'id',
	columns: [
		{ name: 'id', storage: 'text', optional: false, nullable: false },
		{ name: 'age', storage: 'integer', optional: false, nullable: true },
		{ name: 'meta', storage: 'json', optional: false, nullable: true },
	],
	indexes: [],
}

export const QUERY_SCHEMA: TableSchema = {
	name: 'users',
	primary: 'id',
	columns: [
		{ name: 'id', storage: 'text', optional: false, nullable: false },
		{ name: 'age', storage: 'integer', optional: false, nullable: false },
		{ name: 'meta', storage: 'json', optional: false, nullable: true },
	],
	indexes: [],
}

export const AGGREGATE_SCHEMA: TableSchema = {
	name: 'users',
	primary: 'id',
	columns: [
		{ name: 'id', storage: 'text', optional: false, nullable: false },
		{ name: 'age', storage: 'integer', optional: false, nullable: false },
		{ name: 'score', storage: 'real', optional: true, nullable: false },
		{ name: 'limit', storage: 'integer', optional: false, nullable: true },
		{ name: 'rank', storage: 'integer', optional: true, nullable: true },
	],
	indexes: [],
}

export const INDEXED_SCHEMA: TableSchema = {
	name: 'users',
	primary: 'id',
	columns: [
		{ name: 'id', storage: 'text', optional: false, nullable: false },
		{ name: 'name', storage: 'text', optional: false, nullable: false },
		{ name: 'age', storage: 'integer', optional: false, nullable: false },
	],
	indexes: [['name'], ['name', 'age']],
}

export const METRICS = {
	id: stringShape(),
	value: optionalShape(nullableShape(numberShape())),
}

export const ACTIVE: QueryInput = {
	conditions: [{ column: 'active', operator: 'equals', values: [true], connector: 'and' }],
}

export const NONE: QueryInput = {
	conditions: [{ column: 'age', operator: 'above', values: [100], connector: 'and' }],
}

export const META_SCHEMA: readonly TableSchema[] = [
	{
		name: 'users',
		primary: 'id',
		columns: [
			{ name: 'id', storage: 'text', optional: false, nullable: false },
			{ name: 'name', storage: 'text', optional: false, nullable: false },
			{ name: 'age', storage: 'integer', optional: false, nullable: false },
			{ name: 'active', storage: 'boolean', optional: false, nullable: false },
			{ name: 'meta', storage: 'json', optional: false, nullable: true },
		],
		indexes: [],
	},
]

export const META_ROWS = [
	{ id: 'u1', name: 'Ada', age: 36, active: true, meta: { score: 9 } },
	{ id: 'u2', name: 'Alan', age: 41, active: false, meta: { score: 3 } },
	{ id: 'u3', name: 'Edsger', age: 50, active: true, meta: { score: 7 } },
	{ id: 'u4', name: 'Grace', age: 22, active: false, meta: { score: 5 } },
]

export const NULL_SCHEMA: readonly TableSchema[] = [
	{
		name: 'users',
		primary: 'id',
		columns: [
			{ name: 'id', storage: 'text', optional: false, nullable: false },
			{ name: 'rank', storage: 'integer', optional: true, nullable: true },
			{ name: 'meta', storage: 'json', optional: true, nullable: true },
		],
		indexes: [],
	},
]

export const NULL_ROWS = [
	{ id: 'u1', rank: 10, meta: { note: null, tag: 'a' } },
	{ id: 'u2', meta: { note: null, tag: 'b' } },
	{ id: 'u3', rank: 20, meta: { tag: 'c' } },
	{ id: 'u4' },
]

export const REFINE_SCHEMA: readonly TableSchema[] = [
	{
		name: 'users',
		primary: 'id',
		columns: [
			{ name: 'id', storage: 'text', optional: false, nullable: false },
			{ name: 'name', storage: 'text', optional: false, nullable: false },
			{ name: 'rank', storage: 'integer', optional: false, nullable: true },
		],
		indexes: [],
	},
]

/** Holds the columns of the paging acceptance table, whose matching set far exceeds one page. */
export const PAGING_TABLES = {
	lines: {
		id: stringShape(),
		book: stringShape(),
		position: integerShape(),
		text: stringShape(),
		parent: optionalShape(stringShape()),
	},
}

/** Holds the indexes of the paging acceptance table: its filter, order, and foreign-key columns. */
export const PAGING_INDEXES: IndexMap = { lines: [['book'], ['text'], ['parent']] }

export type PagingRow = RowOf<typeof PAGING_TABLES.lines>

/**
 * Builds the paging acceptance rows: book `b1` holds positions 0 to 1499 and book `b2` holds
 * 1500 to 1999, and every third row names one of 50 parents.
 *
 * @returns The rows in position order
 */
export function pagingRows(): readonly PagingRow[] {
	return Array.from({ length: 2000 }, (_, position) => ({
		id: 'line-' + String(position).padStart(4, '0'),
		book: position < 1500 ? 'b1' : 'b2',
		position,
		text: 'line ' + String(position).padStart(4, '0'),
		...(position % 3 === 0 ? { parent: 'p' + String(position % 50) } : {}),
	}))
}

/**
 * Creates the paging acceptance database over a recorded SQLite driver.
 *
 * @param path - The SQLite path; default `':memory:'`
 * @returns The recorder and the database over its driver
 */
export function createPagingDatabase(path = ':memory:'): {
	readonly recorder: StorageRecorder
	readonly database: DatabaseInterface<typeof PAGING_TABLES>
} {
	const recorder = new StorageRecorder(createSQLiteDriver({ path }))
	const database = createDatabase({
		driver: recorder.driver,
		tables: PAGING_TABLES,
		indexes: PAGING_INDEXES,
	})
	return { recorder, database }
}

/** Holds the schema of the plan-reading table: a text primary key and four plain indexes. */
export const EXPLAIN_SCHEMA: TableSchema = {
	name: 'lines',
	primary: 'id',
	columns: [
		{ name: 'id', storage: 'text', optional: false, nullable: false },
		{ name: 'organization_id', storage: 'text', optional: false, nullable: false },
		{ name: 'text', storage: 'text', optional: false, nullable: false },
		{ name: 'position', storage: 'integer', optional: false, nullable: false },
		{ name: 'parent', storage: 'text', optional: true, nullable: false },
	],
	indexes: [['organization_id'], ['text'], ['parent'], ['position']],
}

/** Holds the schema a `table.add` step declares over a physical table the stored schema omits. */
export const ADOPTED_SCHEMA: TableSchema = {
	name: 'logs',
	primary: 'id',
	columns: [
		{ name: 'id', storage: 'text', optional: false, nullable: false },
		{ name: 'value', storage: 'integer', optional: false, nullable: false },
	],
	indexes: [['value']],
}

/**
 * Creates an in-memory SQLite database holding 3000 rows of {@link EXPLAIN_SCHEMA}, optionally
 * populated with `sqlite_stat1` through `ANALYZE`.
 *
 * @param analyze - When `true`, runs `ANALYZE` before returning; defaults to `false`
 * @returns The connected database; the caller closes it
 */
export function createExplainDatabase(analyze = false): SQLiteDatabaseInterface {
	const database = createSQLiteDatabase({ path: ':memory:' })
	database.connect()
	database.execute(schemaToTable(EXPLAIN_SCHEMA))
	for (const sql of schemaToIndexes(EXPLAIN_SCHEMA)) database.execute(sql)
	const insert = database.prepare(
		'INSERT INTO "lines" ("id", "organization_id", "text", "position", "parent") VALUES (?, ?, ?, ?, ?)',
	)
	database.transact(() => {
		for (const position of Array.from({ length: 3000 }, (_, index) => index)) {
			insert.execute([
				'line-' + String(position).padStart(4, '0'),
				'org-' + String(position % 5),
				'line ' + String(position).padStart(4, '0'),
				position,
				position % 3 === 0 ? 'p' + String(position % 50) : null,
			])
		}
	})
	if (analyze) database.execute('ANALYZE')
	return database
}

/**
 * Compiles the native side of a read's SQLite plan and returns its `EXPLAIN QUERY PLAN`
 * details, joined by ` | `.
 *
 * @param database - The database holding {@link EXPLAIN_SCHEMA}
 * @param input - The read to plan
 * @returns The plan details
 */
export function explainRead(database: SQLiteDatabaseInterface, input: ReadInput): string {
	const compiled = compileQuerySQL(planSQLiteQuery(input, EXPLAIN_SCHEMA).native, EXPLAIN_SCHEMA)
	return database
		.prepare('EXPLAIN QUERY PLAN SELECT * FROM "lines" ' + compiled.sql)
		.all(compiled.parameters)
		.map((row) => String(row.detail))
		.join(' | ')
}

/**
 * Builds the pinned read of the primary-key acceptance: `id any` over a list of keys beside
 * an indexed `organization_id` equals, optionally ordered by the indexed `position`.
 *
 * @param count - The number of listed keys
 * @param ordered - If `true`, orders by `position`; if `false`, adds no order
 * @returns The read
 */
export function pinnedRead(count: number, ordered: boolean): ReadInput {
	return {
		conditions: [
			{
				column: 'id',
				operator: 'any',
				values: Array.from(
					{ length: count },
					(_, index) => 'line-' + String((index * 7) % 3000).padStart(4, '0'),
				),
				connector: 'and',
			},
			{ column: 'organization_id', operator: 'equals', values: ['org-1'], connector: 'and' },
		],
		...(ordered ? { order: [{ column: 'position', direction: 'ascending' as const }] } : {}),
	}
}

/** Holds the stored values of each storage the operator matrix seeds, in ascending order. */
export const MATRIX_VALUES = {
	text: ['', 'Ada', 'ada', 'b', 'x😀y', 'zz', 'É'],
	integer: [-5, 0, 1, 36, 100],
	real: [-1.5, 0, 0.25, 36, 1e10],
	boolean: [false, true],
} as const

/** Names a storage the operator matrix covers. */
export type MatrixStorage = keyof typeof MATRIX_VALUES

/**
 * Creates the matrix databases for one storage and flag combination: one over SQLite and
 * one over the Memory driver, each holding the storage's values, an absent row when the
 * column is optional, and a `null` row when it is nullable.
 *
 * @param storage - The column storage
 * @param optional - If `true`, the column accepts absence; if `false`, it does not
 * @param nullable - If `true`, the column accepts `null`; if `false`, it does not
 * @returns The SQLite and Memory tables, seeded identically
 */
export async function createMatrixTables(
	storage: MatrixStorage,
	optional: boolean,
	nullable: boolean,
): Promise<{
	readonly sqlite: DatabaseInterface<{ readonly cells: ColumnMap }>
	readonly memory: DatabaseInterface<{ readonly cells: ColumnMap }>
}> {
	const base =
		storage === 'text'
			? stringShape()
			: storage === 'integer'
				? integerShape()
				: storage === 'real'
					? numberShape()
					: booleanShape()
	const flagged = nullable ? nullableShape(base) : base
	const shape = optional ? optionalShape(flagged) : flagged
	const tables: { readonly cells: ColumnMap } = { cells: { id: stringShape(), value: shape } }
	const sqlite = createDatabase({ driver: createSQLiteDriver({ path: ':memory:' }), tables })
	const memory = createDatabase({ driver: createInMemoryDriver(), tables })
	const values: ReadonlyArray<string | number | boolean> = MATRIX_VALUES[storage]
	const rows = [
		...values.map((value, index) => ({ id: 'v' + String(index), value })),
		...values.map((value, index) => ({ id: 'w' + String(index), value })),
		...(optional ? [{ id: 'absent' }] : []),
		...(nullable ? [{ id: 'null', value: null }] : []),
	]
	for (const database of [sqlite, memory]) {
		await database.table('cells').set(rows)
	}
	return { sqlite, memory }
}

/**
 * Builds a one-condition matrix read on the `value` column.
 *
 * @param operator - The operator
 * @param operands - The operands
 * @returns The read
 */
export function matrixCondition(
	operator: ConditionOperator,
	operands: readonly unknown[],
): QueryInput {
	return { conditions: [{ column: 'value', operator, values: operands, connector: 'and' }] }
}

/**
 * Builds the matrix reads for one storage: every operator with operands of the storage's
 * class, `null` operands, empty lists, the text operators on text, and orders with a page.
 *
 * @param storage - The column storage
 * @returns The reads
 */
export function matrixReads(storage: MatrixStorage): readonly QueryInput[] {
	const values: readonly unknown[] = MATRIX_VALUES[storage]
	const low = values[1]
	const high = values.at(-2)
	const text =
		storage === 'text'
			? [
					matrixCondition('like', ['a%']),
					matrixCondition('like', ['x_y']),
					matrixCondition('like', ['%A%']),
					matrixCondition('glob', ['A*']),
					matrixCondition('glob', ['x?y']),
					matrixCondition('starts', ['a']),
					matrixCondition('starts', ['']),
					matrixCondition('ends', ['a']),
				]
			: []
	return [
		matrixCondition('equals', [low]),
		matrixCondition('equals', [null]),
		matrixCondition('equals', [undefined]),
		matrixCondition('not', [undefined]),
		matrixCondition('any', [low, null]),
		matrixCondition('any', [null]),
		matrixCondition('any', [undefined, high]),
		matrixCondition('none', [low, null]),
		matrixCondition('none', [null]),
		matrixCondition('none', [undefined, high]),
		matrixCondition('not', [low]),
		matrixCondition('not', [null]),
		matrixCondition('above', [low]),
		matrixCondition('below', [high]),
		matrixCondition('from', [low]),
		matrixCondition('to', [high]),
		matrixCondition('between', [low, high]),
		matrixCondition('any', [low, high]),
		matrixCondition('any', []),
		matrixCondition('none', [low]),
		matrixCondition('none', []),
		matrixCondition('absent', []),
		matrixCondition('present', []),
		...text,
		{ order: [{ column: 'value', direction: 'ascending' }], limit: 5, offset: 1 },
		{ order: [{ column: 'value', direction: 'descending' }], limit: 5, offset: 1 },
	]
}

/**
 * Checks whether the door admits a matrix read on a column of the given flags: a `null` operand
 * needs a nullable column and an `undefined` operand an optional one.
 *
 * @remarks
 * Every matrix read uses `null` and `undefined` only under `equals`, `not`, `any`, and `none`,
 * and every other operand holds its storage's class, so the column's flags alone decide.
 *
 * @param input - The matrix read
 * @param optional - If `true`, the column accepts absence; if `false`, it does not
 * @param nullable - If `true`, the column accepts `null`; if `false`, it does not
 * @returns True if every operand of the read stands on the column; false otherwise
 */
export function isMatrixAdmitted(input: QueryInput, optional: boolean, nullable: boolean): boolean {
	return (input.conditions ?? []).every((condition) =>
		condition.values.every(
			(value) => (value !== null || nullable) && (value !== undefined || optional),
		),
	)
}

/**
 * Builds the schema of the matrix table for one storage and flag combination.
 *
 * @param storage - The column storage
 * @param optional - If `true`, the column accepts absence; if `false`, it does not
 * @param nullable - If `true`, the column accepts `null`; if `false`, it does not
 * @returns The `cells` schema
 */
export function matrixSchema(
	storage: MatrixStorage,
	optional: boolean,
	nullable: boolean,
): TableSchema {
	return {
		name: 'cells',
		primary: 'id',
		columns: [
			{ name: 'id', storage: 'text', optional: false, nullable: false },
			{ name: 'value', storage, optional, nullable },
		],
		indexes: [],
	}
}

/**
 * Plants the rows-read tripwire: a blob, written through a second connection, in a declared
 * `text` column of one row keyed by `id`. The SQLite driver cannot decode the cell, so a read
 * that decodes the row raises `DRIVER` naming the table, the key, and the column. Plant it at a
 * key inside a read's range and beyond its page, and a read that reads past its bound fails.
 *
 * @param path - The SQLite file
 * @param table - The table holding the row
 * @param key - The row's `id`
 * @param column - The `text` column the blob replaces
 * @throws An `Error` when no row holds the key, so a tripwire that missed never reads as set
 */
export function plantTripwire(path: string, table: string, key: string, column: string): void {
	const database = createSQLiteDatabase({ path })
	database.connect()
	try {
		const { changes } = database
			.prepare(
				'UPDATE ' +
					quoteIdentifier(table) +
					' SET ' +
					quoteIdentifier(column) +
					' = ? WHERE "id" = ?',
			)
			.execute([new Uint8Array([0]), key])
		if (changes !== 1) throw new Error(`No row of ${table} holds the tripwire key ${key}`)
	} finally {
		database.close()
	}
}

/**
 * Holds the write lock of a SQLite file on a worker thread: the worker opens its own
 * connection, takes `BEGIN IMMEDIATE`, runs one write, and commits after `delay` ms.
 *
 * @param path - The SQLite file
 * @param sql - The write the holder runs inside its transaction
 * @param parameters - The write's bound values
 * @param delay - The time the holder keeps the lock, in ms
 * @returns The worker and a promise that settles when the holder has committed
 */
export async function holdWriteLock(
	path: string,
	sql: string,
	parameters: readonly SQLiteValue[],
	delay: number,
): Promise<{ readonly worker: Worker; readonly committed: Promise<readonly [unknown]> }> {
	const worker = new Worker(HOLDER_SOURCE, {
		eval: true,
		workerData: { path, sql, parameters, delay },
	})
	await waitForEvent<readonly [unknown]>((listener) => {
		worker.once('message', listener)
		return () => worker.off('message', listener)
	}, 'the worker holds the write lock')
	const committed = waitForEvent<readonly [unknown]>((listener) => {
		worker.once('message', listener)
		return () => worker.off('message', listener)
	}, 'the worker commits')
	return { worker, committed }
}

/**
 * Builds one row of the driver battery's `users` table ({@link SQLITE_SCHEMA}).
 *
 * @param id - The row's key, also its name
 * @returns The row
 */
export function buildDriverRow(id: string): Row {
	return { id, name: id, age: 1, active: true }
}

/**
 * Builds the key and row lists of a batch of driver-battery `users` rows: 40 names, each age
 * once, keys in ascending order.
 *
 * @param count - The number of rows
 * @returns The keys and the rows, in the order a list `write` takes them
 */
export function buildDriverRows(count: number): readonly [readonly string[], readonly Row[]] {
	const rows = Array.from({ length: count }, (_, index) => ({
		id: 'u' + String(index).padStart(6, '0'),
		name: 'n' + String(index % 40),
		age: index,
		active: true,
	}))
	return [rows.map((row) => row.id), rows]
}

/**
 * Reads the statistics `sqlite_stat1` holds for one table's indexes, through a second
 * connection.
 *
 * @param path - The SQLite file
 * @param table - The table
 * @returns Each index name with its `stat` text, empty when the file holds no `sqlite_stat1`
 */
export function readStatistics(path: string, table: string): Readonly<Record<string, string>> {
	const database = createSQLiteDatabase({ path })
	database.connect()
	try {
		const held = database
			.prepare('SELECT count(*) AS "count" FROM "sqlite_schema" WHERE "name" = ?')
			.get(['sqlite_stat1'])
		if (held?.count === 0) return {}
		return Object.fromEntries(
			database
				.prepare('SELECT "idx", "stat" FROM "sqlite_stat1" WHERE "tbl" = ? ORDER BY "idx"')
				.all([table])
				.map((row) => [String(row.idx), String(row.stat)]),
		)
	} finally {
		database.close()
	}
}

/**
 * Overwrites the root page of one index of a closed SQLite file with `0xff` bytes, located
 * through `sqlite_schema.rootpage` and the page size, so a read of that index raises
 * `SQLITE_CORRUPT` while the table and its other indexes read as before.
 *
 * @param path - The SQLite file, closed and checkpointed
 * @param index - The index name
 * @throws An `Error` when the file holds no index of that name
 */
export function corruptIndexPage(path: string, index: string): void {
	const database = createSQLiteDatabase({ path })
	database.connect()
	const located = attempt(() => ({
		root: Number(
			database
				.prepare('SELECT "rootpage" FROM "sqlite_schema" WHERE "type" = ? AND "name" = ?')
				.get(['index', index])?.rootpage,
		),
		size: Number(database.pragma('page_size')),
	}))
	database.close()
	if (!located.success) throw located.error
	const { root, size } = located.value
	if (!Number.isInteger(root) || root < 1) throw new Error(`The file holds no index named ${index}`)
	const handle = openSync(path, 'r+')
	try {
		writeSync(handle, Buffer.alloc(size, 0xff), 0, size, (root - 1) * size)
	} finally {
		closeSync(handle)
	}
}

/**
 * Holds the worker-thread write holder's source: it runs from text because a worker cannot
 * resolve this workspace's aliases, and it reaches `node:sqlite` alone.
 */
export const HOLDER_SOURCE = [
	"const { parentPort, workerData } = require('node:worker_threads')",
	"const { DatabaseSync } = require('node:sqlite')",
	'const database = new DatabaseSync(workerData.path)',
	"database.exec('BEGIN IMMEDIATE')",
	'database.prepare(workerData.sql).run(...workerData.parameters)',
	"parentPort.postMessage('held')",
	'setTimeout(() => {',
	"\tdatabase.exec('COMMIT')",
	'\tdatabase.close()',
	"\tparentPort.postMessage('committed')",
	'}, workerData.delay)',
].join('\n')

/**
 * Creates the paging database over an injected internal fallback: a SQLite driver whose
 * `records` decodes every row through `scan` and filters in the core engine — the
 * negative control of the corrupt-row detector.
 *
 * @param path - The SQLite file the paging database holds
 * @returns The database over the fallback driver
 */
export function createFallbackPagingDatabase(
	path: string,
	partial = false,
): DatabaseInterface<typeof PAGING_TABLES> {
	return createDatabase({
		driver: partial
			? new PartialFallbackSQLiteDriver({ path })
			: new FallbackSQLiteDriver({ path }),
		tables: PAGING_TABLES,
		indexes: PAGING_INDEXES,
	})
}

/**
 * Falls back inside `records`, `stream`, and `aggregate`: decodes every row through `scan`,
 * then answers in the core engine.
 */
export class FallbackSQLiteDriver extends SQLiteDriverClass {
	override async records(table: string, input: QueryInput): Promise<readonly Row[]> {
		return applyQuery(await Array.fromAsync(this.scan(table)), input)
	}

	override async *stream(table: string, input: QueryInput): AsyncIterable<Row> {
		yield* applyQuery(await Array.fromAsync(this.scan(table)), input)
	}

	override async aggregate(
		table: string,
		operation: AggregateOperation,
		column: FieldPath,
		input: QueryInput,
	): Promise<number | undefined> {
		const rows = filterRows(await Array.fromAsync(this.scan(table)), input.conditions ?? [])
		return computeAggregate(rows, operation, column)
	}
}

/**
 * Falls back in part inside `records`: runs the filter in SQL, then orders and pages the
 * filtered rows in the core engine.
 */
export class PartialFallbackSQLiteDriver extends SQLiteDriverClass {
	override async records(table: string, input: QueryInput): Promise<readonly Row[]> {
		const filtered = await super.records(
			table,
			input.conditions === undefined ? {} : { conditions: input.conditions },
		)
		return applyQuery(filtered, {
			...(input.order === undefined ? {} : { order: input.order }),
			...(input.limit === undefined ? {} : { limit: input.limit }),
			...(input.offset === undefined ? {} : { offset: input.offset }),
		})
	}
}

/** Holds the columns of the nested prefilter table: a `json` column that is both optional and nullable. */
export const NESTED_TABLES = {
	docs: { id: stringShape(), meta: optionalShape(nullableShape(jsonShape())) },
}

/**
 * Holds the nested prefilter rows: every scalar class at `meta.tag` and the classes a JSON
 * function reads alike (`1`, `true`, and `'1'`; `null` and absence), an object and an array at
 * the path, a dotted key, a deeper path, and heads that hold explicit `null`, no value, a
 * scalar, and an array.
 */
export const NESTED_ROWS: ReadonlyArray<RowOf<typeof NESTED_TABLES.docs>> = Object.freeze([
	{ id: 'd01', meta: { tag: 'red' } },
	{ id: 'd02', meta: { tag: 'Red' } },
	{ id: 'd03', meta: { tag: '1' } },
	{ id: 'd04', meta: { tag: 1 } },
	{ id: 'd05', meta: { tag: 1.5 } },
	{ id: 'd06', meta: { tag: 2 ** 60 } },
	{ id: 'd07', meta: { tag: 2 ** 60 + 256 } },
	{ id: 'd08', meta: { tag: true } },
	{ id: 'd09', meta: { tag: false } },
	{ id: 'd10', meta: { tag: 0 } },
	{ id: 'd11', meta: { tag: null } },
	{ id: 'd12', meta: { other: 'red' } },
	{ id: 'd13', meta: { tag: { red: 1 } } },
	{ id: 'd14', meta: { tag: ['red'] } },
	{ id: 'd15', meta: { tag: 'x😀y' } },
	{ id: 'd16', meta: { 'a.b': 'red', a: { b: 'blue' } } },
	{ id: 'd17', meta: null },
	{ id: 'd18' },
	{ id: 'd19', meta: 'red' },
	{ id: 'd20', meta: ['red', 1] },
	{ id: 'd21', meta: { tag: 'null' } },
	{ id: 'd22', meta: { tag: 0.1 } },
	{ id: 'd23', meta: { deep: { tag: 'red' } } },
	{ id: 'd24', meta: { tag: '' } },
	{ id: 'd25', meta: { 'x.y': 3, x: { y: 9 } } },
	{ id: 'd26', meta: { 'x.y': 4 } },
	{ id: 'd27', meta: { 'a\u0000b': 'red', a: { b: 'red' } } },
])

/** Holds the scalar operands of each nested prefilter class. */
export const NESTED_OPERANDS = {
	string: ['red', '1', 'x😀y', 'null', '', 'blue'],
	number: [1, 1.5, 2 ** 60, 2 ** 60 + 256, 0, -0, 0.1, 7],
	boolean: [true, false],
	null: [null],
	undefined: [undefined],
} as const

/** Names a scalar class of the nested prefilter. */
export type NestedClass = keyof typeof NESTED_OPERANDS

/** Lists the scalar classes of the nested prefilter. */
export const NESTED_CLASSES: readonly NestedClass[] = Object.freeze([
	'string',
	'number',
	'boolean',
	'null',
	'undefined',
])

/** Holds the query that lists a table's indexes by name, the column `name` in name order. */
export const INDEX_LIST_SQL = 'SELECT "name" FROM pragma_index_list(?) ORDER BY "name"'

/**
 * Builds the nested prefilter reads of one operator over one scalar class: each operand alone
 * at each path for `equals` and `not`, and the class's whole list, the list beside an operand
 * of every other class, and the empty list for `any` and `none`.
 *
 * @param operator - The equality-family operator
 * @param scalar - The operand class
 * @returns The reads
 */
export function nestedReads(
	operator: 'equals' | 'not' | 'any' | 'none',
	scalar: NestedClass,
): readonly QueryInput[] {
	const operands: readonly unknown[] = NESTED_OPERANDS[scalar]
	const paths = [
		['meta', 'tag'],
		['meta', 'a.b'],
		['meta', 'deep', 'tag'],
	]
	const lists =
		operator === 'any' || operator === 'none'
			? [operands, [...operands, 'red', 1, true, null, undefined], []]
			: operands.map((operand) => [operand])
	return paths.flatMap((column) =>
		lists.map((values) => ({
			conditions: [{ column, operator, values, connector: 'and' as const }],
		})),
	)
}

/**
 * Creates the nested prefilter databases: one over a SQLite driver and one over the Memory
 * driver, each holding {@link NESTED_ROWS}.
 *
 * @returns The SQLite driver, its database, and the Memory database
 */
export async function createNestedTables(): Promise<{
	readonly driver: SQLiteDriver
	readonly sqlite: DatabaseInterface<typeof NESTED_TABLES>
	readonly memory: DatabaseInterface<typeof NESTED_TABLES>
}> {
	const driver = createSQLiteDriver({ path: ':memory:' })
	const sqlite = createDatabase({ driver, tables: NESTED_TABLES })
	const memory = createDatabase({ driver: createInMemoryDriver(), tables: NESTED_TABLES })
	for (const database of [sqlite, memory]) await database.table('docs').set(NESTED_ROWS)
	return { driver, sqlite, memory }
}

/** Holds the columns of the bench table, the client shape the bench readings use. */
export const BENCH_TABLES = {
	items: {
		id: stringShape(),
		organization: stringShape(),
		rank: integerShape(),
		body: stringShape(),
	},
}

/** Holds the bench table's index: its tenant column. */
export const BENCH_INDEXES: IndexMap = { items: [['organization']] }

/** Holds the bench table's row count, the size of taverna's data slice. */
export const BENCH_ROWS = 80646

/** Names a bench row width: narrow rows, or mostly short text with a tail of long text. */
export type BenchWidth = 'narrow' | 'mixed'

/**
 * Builds one bench row: 40 tenants and, for mixed rows, a body of 24 characters with every
 * seventh at 300 and every fiftieth at 2000.
 *
 * @param index - The row's position
 * @param width - The row width
 * @returns The row
 */
export function buildBenchRow(index: number, width: BenchWidth): RowOf<typeof BENCH_TABLES.items> {
	const length = width === 'narrow' ? 1 : index % 50 === 0 ? 2000 : index % 7 === 0 ? 300 : 24
	return {
		id: 'k' + String(index).padStart(7, '0'),
		organization: 'o' + String(index % 40),
		rank: index,
		body: 'x'.repeat(length),
	}
}

/**
 * Yields bench keys without end, stepping through every row by a stride coprime to
 * {@link BENCH_ROWS}, so consecutive reads land on distant pages.
 *
 * @param step - The stride
 * @yields The next key
 */
export function* cycleBenchKeys(step: number): Generator<string, never> {
	while (true) {
		yield* Array.from({ length: BENCH_ROWS }, (_, index) =>
			String(buildBenchRow((index * step) % BENCH_ROWS, 'narrow').id),
		)
	}
}

/**
 * Creates the bench database on a file under WAL with `synchronous` FULL, seeded with
 * {@link BENCH_ROWS} rows, and a second wrapper connection to the file for the wrapper-alone
 * arms.
 *
 * @param path - The SQLite file
 * @param width - The row width
 * @returns The database and the connected wrapper; the caller closes both
 */
export async function createBenchDatabase(
	path: string,
	width: BenchWidth,
): Promise<{
	readonly database: DatabaseInterface<typeof BENCH_TABLES>
	readonly wrapper: SQLiteDatabaseInterface
}> {
	const database = createDatabase({
		driver: createSQLiteDriver({ path, pragmas: { synchronous: 'FULL' } }),
		tables: BENCH_TABLES,
		indexes: BENCH_INDEXES,
	})
	const rows = Array.from({ length: BENCH_ROWS }, (_, index) => buildBenchRow(index, width))
	for (const offset of Array.from(
		{ length: Math.ceil(BENCH_ROWS / 5000) },
		(_, index) => index * 5000,
	)) {
		await database.transaction(async (scope) => {
			await scope.table('items').set(rows.slice(offset, offset + 5000))
		})
	}
	const wrapper = createSQLiteDatabase({ path })
	wrapper.connect()
	return { database, wrapper }
}

/**
 * Holds the ESM/CJS cross-copy branded-error probe run against the installed distribution package.
 */
export const BRANDED_ERROR_PROBE_SOURCE = `import assert from 'node:assert/strict'
import { cpSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
const require = createRequire(import.meta.url)
const installed = dirname(require.resolve('@orkestrel/database/package.json'))
cpSync(installed, join(dirname(installed), 'database-copy'), { recursive: true })
const modules = [
	await import('@orkestrel/database'),
	require('@orkestrel/database'),
	await import('@orkestrel/database-copy'),
	require('@orkestrel/database-copy'),
]
const brand = Symbol.for('@orkestrel/database.DatabaseError')
assert.equal(new Set(modules.map((entry) => entry.DatabaseError)).size, modules.length)
assert.notEqual(modules[0].DatabaseError, modules[1].DatabaseError)
assert.notEqual(modules[0].DatabaseError, modules[2].DatabaseError)
for (const creator of modules) {
	const original = new creator.DatabaseError('CONFLICT', 'failure', { table: 'users' })
	class DerivedError extends creator.DatabaseError {}
	const derived = new DerivedError('NOT_FOUND', 'missing')
	derived.name = 'RenamedSubclass'
	assert.deepEqual(Object.getOwnPropertyDescriptor(original, brand), {
		value: original, enumerable: false, writable: false, configurable: false,
	})
	const plain = {}
	Object.defineProperty(plain, brand, { value: plain })
	const unbranded = Object.assign(new Error('look-alike'), { name: 'DatabaseError', code: 'CONFLICT' })
	const refused = new creator.DatabaseError('VALIDATION', 'failure', {
		table: 'users', faults: [{ reason: 'extra', path: ['nickname'] }],
	})
	const corrupt = new creator.DatabaseError('VALIDATION', 'failure', {
		table: 'users', faults: [{ reason: 'extra', path: ['nickname'], value: 'Ace' }],
	})
	for (const observer of modules) {
		assert.equal(observer.isDatabaseError(original), true)
		assert.equal(observer.isDatabaseError(derived), true)
		assert.equal(observer.isDatabaseError(refused), true)
		assert.equal(observer.isDatabaseError(corrupt), false)
		assert.equal(observer.isDatabaseError(unbranded), false)
		assert.equal(observer.isDatabaseError(new Proxy(original, {})), false)
		assert.equal(observer.isDatabaseError(plain), false)
	}
}
process.stdout.write('branded-errors\\n')
`

/** Names the lifecycle states covered by `tests/fixtures/matrices/database.md`. */
export type DatabaseMatrixState = 'idle' | 'open' | 'failed' | 'closed'

/** Names the lifecycle events covered by `tests/fixtures/matrices/database.md`. */
export type DatabaseMatrixEvent = 'open' | 'migrate' | 'import' | 'transact' | 'tableOp' | 'close'

/** Names the storage drivers exercised by `tests/fixtures/matrices/database.md`. */
export type DatabaseMatrixDriver = 'memory' | 'json' | 'sqlite'

/** Names the input classification axis in `tests/fixtures/matrices/database.md`. */
export type DatabaseMatrixKind = 'ok' | 'fault'

/** Lists every lifecycle state modeled in `database.md`. */
export const DATABASE_STATES: readonly DatabaseMatrixState[] = Object.freeze([
	'idle',
	'open',
	'failed',
	'closed',
])

/** Lists every lifecycle event modeled in `database.md`. */
export const DATABASE_LIFECYCLE_EVENTS: readonly DatabaseMatrixEvent[] = Object.freeze([
	'open',
	'migrate',
	'import',
	'transact',
	'tableOp',
	'close',
])

/** Lists every driver backend modeled in `database.md`. */
export const DATABASE_DRIVERS: readonly DatabaseMatrixDriver[] = Object.freeze([
	'memory',
	'json',
	'sqlite',
])

/** Lists every input class modeled in `database.md`. */
export const DATABASE_KINDS: readonly DatabaseMatrixKind[] = Object.freeze(['ok', 'fault'])

/** Lists spoken rationale checks verifying every prose claim in `database.md` is grounded. */
export const DATABASE_SPOKEN: ReadonlyArray<readonly [RegExp, readonly string[]]> = Object.freeze([
	[/\bdriver\b/iu, ['driver']],
	[/\b(?:fault|faulty)\b/iu, ['kind']],
	[/\b(?:idle|failed)\b/u, ['from']],
])

/** Holds transition-model completeness and reachability options for `database.md`. */
export const DATABASE_MATRIX_OPTIONS: MatrixTransitionOptions = Object.freeze({
	states: DATABASE_STATES,
	events: DATABASE_LIFECYCLE_EVENTS,
	initial: ['idle'],
	terminal: ['closed'],
	from: 'from',
	event: 'event',
	to: 'to',
	guards: buildMatrixSubjects({ driver: DATABASE_DRIVERS, kind: DATABASE_KINDS }),
})

/** Names the cursor lifecycle states covered by `tests/fixtures/matrices/cursor.md`. */
export type CursorMatrixState = 'positioned' | 'cleared' | 'exhausted' | 'closed'

/** Names the cursor operations covered by `tests/fixtures/matrices/cursor.md`. */
export type CursorMatrixEvent = 'next' | 'update' | 'remove' | 'close'

/** Names the enclosing transaction scope state in `tests/fixtures/matrices/cursor.md`. */
export type CursorMatrixScope = 'active' | 'settled'

/** Names whether another unread row remains ahead of the cursor. */
export type CursorMatrixMore = 'yes' | 'no'

/** Lists every cursor state modeled in `cursor.md`. */
export const CURSOR_STATES: readonly CursorMatrixState[] = Object.freeze([
	'positioned',
	'cleared',
	'exhausted',
	'closed',
])

/** Lists every cursor operation modeled in `cursor.md`. */
export const CURSOR_EVENTS: readonly CursorMatrixEvent[] = Object.freeze([
	'next',
	'update',
	'remove',
	'close',
])

/** Lists every scope state modeled in `cursor.md`. */
export const CURSOR_SCOPES: readonly CursorMatrixScope[] = Object.freeze(['active', 'settled'])

/** Lists whether another unread key follows the cursor position. */
export const CURSOR_MORE: readonly CursorMatrixMore[] = Object.freeze(['yes', 'no'])

/** Lists spoken rationale checks verifying every prose claim in `cursor.md` is grounded. */
export const CURSOR_SPOKEN: ReadonlyArray<readonly [RegExp, readonly string[]]> = Object.freeze([
	[/\bscope\b/iu, ['scope']],
	[/\bmore rows\b/iu, ['more']],
	[/\b(?:positioned|cleared|exhausted)\b/u, ['from']],
])

/** Holds transition-model completeness and reachability options for `cursor.md`. */
export const CURSOR_MATRIX_OPTIONS: MatrixTransitionOptions = Object.freeze({
	states: CURSOR_STATES,
	events: CURSOR_EVENTS,
	initial: ['positioned'],
	terminal: ['closed'],
	from: 'from',
	event: 'event',
	to: 'to',
	guards: buildMatrixSubjects({ scope: CURSOR_SCOPES, more: CURSOR_MORE }),
})

const MATRIX_USERS_COLUMNS = {
	id: stringShape(),
	name: stringShape(),
}

const MATRIX_CURSOR_COLUMNS = {
	id: stringShape(),
	rank: integerShape(),
}

const MATRIX_ALPHA_SCHEMA: readonly TableSchema[] = Object.freeze([
	{
		name: 'alpha',
		primary: 'id',
		columns: [{ name: 'id', storage: 'text', optional: false, nullable: false }],
		indexes: [],
	},
])

const MATRIX_BETA_SCHEMA: readonly TableSchema[] = Object.freeze([
	{
		name: 'beta',
		primary: 'id',
		columns: [{ name: 'id', storage: 'text', optional: false, nullable: false }],
		indexes: [],
	},
])

/**
 * Loads and parses `tests/fixtures/matrices/database.md`.
 *
 * @returns The parsed `database` {@link Matrix}
 */
export function loadDatabaseMatrix(): Matrix {
	return parseMatrix(
		'database',
		readFileSync(join(WORKSPACE_ROOT, 'tests', 'fixtures', 'matrices', 'database.md'), 'utf8'),
	)
}

/**
 * Loads and parses `tests/fixtures/matrices/cursor.md`.
 *
 * @returns The parsed `cursor` {@link Matrix}
 */
export function loadCursorMatrix(): Matrix {
	return parseMatrix(
		'cursor',
		readFileSync(join(WORKSPACE_ROOT, 'tests', 'fixtures', 'matrices', 'cursor.md'), 'utf8'),
	)
}

interface MatrixDriverHandle {
	readonly driver: DriverInterface
	readonly seedMismatchVersion: () => Promise<void>
	readonly seedAlphaMetadata: () => Promise<void>
	readonly cleanup: () => void
}

function createDriverAtPath(kind: 'json' | 'sqlite', path: string): DriverInterface {
	return kind === 'json' ? createJSONDriver(path) : createSQLiteDriver({ path })
}

function createMatrixDriverHandle(kind: DatabaseMatrixDriver): MatrixDriverHandle {
	if (kind === 'memory') {
		const driver = createInMemoryDriver()
		return {
			driver,
			async seedMismatchVersion(): Promise<void> {
				await driver.open(MATRIX_ALPHA_SCHEMA)
				await driver.stamp?.({ version: 2, schema: MATRIX_ALPHA_SCHEMA })
				await driver.close()
			},
			async seedAlphaMetadata(): Promise<void> {
				await driver.open(MATRIX_ALPHA_SCHEMA)
				await driver.stamp?.({ version: 1, schema: MATRIX_ALPHA_SCHEMA })
				await driver.close()
			},
			cleanup(): void {},
		}
	}
	const temp = tempDatabasePath()
	return {
		driver: createDriverAtPath(kind, temp.path),
		async seedMismatchVersion(): Promise<void> {
			const setup = createDriverAtPath(kind, temp.path)
			try {
				await setup.open(MATRIX_ALPHA_SCHEMA)
				await setup.stamp?.({ version: 2, schema: MATRIX_ALPHA_SCHEMA })
			} finally {
				await setup.close()
			}
		},
		async seedAlphaMetadata(): Promise<void> {
			const setup = createDriverAtPath(kind, temp.path)
			try {
				await setup.open(MATRIX_ALPHA_SCHEMA)
				await setup.stamp?.({ version: 1, schema: MATRIX_ALPHA_SCHEMA })
			} finally {
				await setup.close()
			}
		},
		cleanup: temp.cleanup,
	}
}

async function measureDatabaseError(work: () => Promise<void> | void): Promise<string> {
	try {
		await work()
		return 'ok'
	} catch (error) {
		if (isDatabaseError(error)) return error.code.toLowerCase()
		return 'rollback'
	}
}

function createMatrixDatabase(
	driver: DriverInterface,
): DatabaseInterface<{ readonly users: typeof MATRIX_USERS_COLUMNS }> {
	return createDatabase({
		driver,
		tables: { users: MATRIX_USERS_COLUMNS },
		version: 1,
	})
}

async function arrangeMatrixDatabase(
	from: DatabaseMatrixState,
	event: DatabaseMatrixEvent,
	kind: DatabaseMatrixKind,
	handle: MatrixDriverHandle,
): Promise<DatabaseInterface<{ readonly users: typeof MATRIX_USERS_COLUMNS }>> {
	if (from === 'idle' && event === 'open' && kind === 'fault') {
		await handle.seedMismatchVersion()
	}
	if (from === 'idle' && event === 'migrate' && kind === 'ok') {
		await handle.seedAlphaMetadata()
	}
	if (from === 'idle' && event === 'migrate' && kind === 'fault') {
		await handle.seedAlphaMetadata()
	}
	if (from === 'failed') {
		await handle.seedAlphaMetadata()
	}
	const db = createMatrixDatabase(handle.driver)
	if (from === 'open') {
		await db.open()
	}
	if (from === 'failed') {
		await db.migrate(MATRIX_BETA_SCHEMA).catch(() => undefined)
	}
	if (from === 'closed') {
		await db.open()
		await db.close()
	}
	return db
}

async function applyDatabaseLifecycleEvent(
	db: DatabaseInterface<{ readonly users: typeof MATRIX_USERS_COLUMNS }>,
	event: DatabaseMatrixEvent,
	kind: DatabaseMatrixKind,
): Promise<string> {
	if (event === 'open') {
		return measureDatabaseError(() => db.open())
	}
	if (event === 'migrate') {
		const deployed = kind === 'ok' ? MATRIX_ALPHA_SCHEMA : MATRIX_BETA_SCHEMA
		return measureDatabaseError(async () => {
			await db.migrate(deployed)
		})
	}
	if (event === 'import') {
		return measureDatabaseError(() => {
			db.import({ notes: { id: stringShape() } })
		})
	}
	if (event === 'transact') {
		return measureDatabaseError(async () => {
			await db.transaction(async (scope) => {
				await scope.table('users').set({ id: 'u1', name: 'Ada' })
				if (kind === 'fault') throw new Error('transaction fault')
			})
		})
	}
	if (event === 'tableOp') {
		return measureDatabaseError(async () => {
			await db.table('users').set({ id: 'u1', name: kind === 'ok' ? 'Ada' : '\uD800' })
		})
	}
	return measureDatabaseError(() => db.close())
}

async function observeDatabaseState(
	db: DatabaseInterface<{ readonly users: typeof MATRIX_USERS_COLUMNS }>,
	from: DatabaseMatrixState,
	event: DatabaseMatrixEvent,
	error: string,
): Promise<DatabaseMatrixState> {
	if (db.status === 'closed') return 'closed'
	if (db.status === 'open') return 'open'
	if (from === 'failed' || (event === 'migrate' && error === 'migration')) {
		const probe = await measureDatabaseError(() => db.open())
		if (probe === 'migration') return 'failed'
	}
	return 'idle'
}

/**
 * Executes one real `(from, event, driver, kind)` combination against `InMemoryDriver`, `JSONDriver`,
 * or `SQLiteDriver` and returns its observed {@link MatrixCase}.
 *
 * @param from - Arranged initial lifecycle state
 * @param event - Operation to apply
 * @param driver - Storage backend under test
 * @param kind - Valid or faulting input class
 * @returns The observed matrix case
 */
export async function runDatabaseMatrixSubject(
	from: DatabaseMatrixState,
	event: DatabaseMatrixEvent,
	driver: DatabaseMatrixDriver,
	kind: DatabaseMatrixKind,
): Promise<MatrixCase> {
	const handle = createMatrixDriverHandle(driver)
	const db = await arrangeMatrixDatabase(from, event, kind, handle)
	try {
		const error = await applyDatabaseLifecycleEvent(db, event, kind)
		const to = await observeDatabaseState(db, from, event, error)
		return {
			label: `${from}/${event}/${driver}/${kind}`,
			subject: { from, event, driver, kind },
			observed: { to, error },
		}
	} finally {
		await db.close()
		handle.cleanup()
	}
}

/**
 * Executes every `(from, event, driver, kind)` combination over real `InMemoryDriver`, `JSONDriver`,
 * and `SQLiteDriver` `Database` instances.
 *
 * @returns All observed {@link MatrixCase} records (`144` total)
 */
export async function collectDatabaseMatrixCases(): Promise<readonly MatrixCase[]> {
	const cases: MatrixCase[] = []
	for (const from of DATABASE_STATES) {
		for (const event of DATABASE_LIFECYCLE_EVENTS) {
			for (const driver of DATABASE_DRIVERS) {
				for (const kind of DATABASE_KINDS) {
					cases.push(await runDatabaseMatrixSubject(from, event, driver, kind))
				}
			}
		}
	}
	return cases
}

async function arrangeCursorInTransaction(
	items: TableInterface<{ readonly id: string; readonly rank: number }>,
	from: CursorMatrixState,
): Promise<CursorInterface<{ readonly id: string; readonly rank: number }>> {
	const cursor = await items.cursor()
	if (from === 'cleared') await cursor.remove()
	if (from === 'exhausted') {
		while (!cursor.done) await cursor.next()
	}
	if (from === 'closed') cursor.close()
	return cursor
}

async function applyCursorEvent(
	cursor: CursorInterface<{ readonly id: string; readonly rank: number }>,
	event: CursorMatrixEvent,
): Promise<string> {
	if (event === 'next') return measureDatabaseError(() => cursor.next())
	if (event === 'update') return measureDatabaseError(() => cursor.update({ rank: 99 }))
	if (event === 'remove') return measureDatabaseError(() => cursor.remove())
	cursor.close()
	return 'ok'
}

function classifyCursorState(
	cursor: CursorInterface<{ readonly id: string; readonly rank: number }>,
	from: CursorMatrixState,
	event: CursorMatrixEvent,
): CursorMatrixState {
	if (event === 'close' || from === 'closed') return 'closed'
	if (cursor.done) return 'exhausted'
	if (cursor.value === undefined) return 'cleared'
	return 'positioned'
}

/**
 * Executes one real `(from, event, scope, more)` cursor transition case against a live
 * `Database` transaction and `Cursor`.
 *
 * @param from - Arranged cursor state
 * @param event - Cursor operation to execute
 * @param scope - Active or settled enclosing transaction scope
 * @param more - Whether a second unread key follows the initial row
 * @returns The observed {@link MatrixCase}
 */
async function runSettledCursorCase(
	db: DatabaseInterface<{ readonly items: typeof MATRIX_CURSOR_COLUMNS }>,
	from: CursorMatrixState,
	event: CursorMatrixEvent,
): Promise<Readonly<Record<string, MatrixValue>>> {
	const cursor = await db.transaction((tx) => arrangeCursorInTransaction(tx.table('items'), from))
	const error = await applyCursorEvent(cursor, event)
	return {
		error,
		to: classifyCursorState(cursor, from, event),
		done: cursor.done ? 'yes' : 'no',
		present: cursor.value !== undefined ? 'yes' : 'no',
	}
}

export async function runCursorMatrixSubject(
	from: CursorMatrixState,
	event: CursorMatrixEvent,
	scope: CursorMatrixScope,
	more: CursorMatrixMore,
): Promise<MatrixCase> {
	const db = createDatabase({
		driver: createInMemoryDriver(),
		tables: { items: MATRIX_CURSOR_COLUMNS },
	})
	try {
		const initialRows =
			more === 'yes'
				? [
						{ id: 'a', rank: 1 },
						{ id: 'b', rank: 2 },
					]
				: [{ id: 'a', rank: 1 }]
		await db.table('items').set(initialRows)
		const settledOutcome =
			scope === 'active'
				? await db.transaction(async (tx) => {
						const cursor = await arrangeCursorInTransaction(tx.table('items'), from)
						const error = await applyCursorEvent(cursor, event)
						return {
							error,
							to: classifyCursorState(cursor, from, event),
							done: cursor.done ? 'yes' : 'no',
							present: cursor.value !== undefined ? 'yes' : 'no',
						}
					})
				: await runSettledCursorCase(db, from, event)
		return {
			label: `${from}/${event}/${scope}/${more}`,
			subject: { from, event, scope, more },
			observed: settledOutcome,
		}
	} finally {
		await db.close()
	}
}

/**
 * Executes every `(from, event, scope, more)` combination over real `Database` transactions and
 * `Cursor` instances.
 *
 * @returns All observed {@link MatrixCase} records (`64` total)
 */
export async function collectCursorMatrixCases(): Promise<readonly MatrixCase[]> {
	const cases: MatrixCase[] = []
	for (const from of CURSOR_STATES) {
		for (const event of CURSOR_EVENTS) {
			for (const scope of CURSOR_SCOPES) {
				for (const more of CURSOR_MORE) {
					cases.push(await runCursorMatrixSubject(from, event, scope, more))
				}
			}
		}
	}
	return cases
}

/** Carries one live `Database` scenario fixture across `arrange`, `act`, and `assert`. */
export interface DatabaseScenarioContext {
	readonly driver: DatabaseMatrixDriver
	readonly kind: DatabaseMatrixKind
	readonly expectedError: string
	readonly handle: MatrixDriverHandle
	readonly db: DatabaseInterface<{ readonly users: typeof MATRIX_USERS_COLUMNS }>
}

interface DatabaseScenarioSpec {
	readonly name: string
	readonly from: DatabaseMatrixState
	readonly event: DatabaseMatrixEvent
	readonly to: DatabaseMatrixState
	readonly kind: DatabaseMatrixKind
	readonly expectedError: string
}

const DATABASE_SCENARIO_SPECS: readonly DatabaseScenarioSpec[] = Object.freeze([
	{
		name: 'idle + open (ok) -> open',
		from: 'idle',
		event: 'open',
		to: 'open',
		kind: 'ok',
		expectedError: 'ok',
	},
	{
		name: 'idle + open (fault) -> open',
		from: 'idle',
		event: 'open',
		to: 'open',
		kind: 'fault',
		expectedError: 'migration',
	},
	{
		name: 'idle + migrate (ok) -> open',
		from: 'idle',
		event: 'migrate',
		to: 'open',
		kind: 'ok',
		expectedError: 'ok',
	},
	{
		name: 'idle + migrate (fault) -> failed',
		from: 'idle',
		event: 'migrate',
		to: 'failed',
		kind: 'fault',
		expectedError: 'migration',
	},
	{
		name: 'idle + import -> idle',
		from: 'idle',
		event: 'import',
		to: 'idle',
		kind: 'ok',
		expectedError: 'ok',
	},
	{
		name: 'idle + transact (commit) -> open',
		from: 'idle',
		event: 'transact',
		to: 'open',
		kind: 'ok',
		expectedError: 'ok',
	},
	{
		name: 'idle + transact (rollback) -> open',
		from: 'idle',
		event: 'transact',
		to: 'open',
		kind: 'fault',
		expectedError: 'rollback',
	},
	{
		name: 'idle + tableOp (ok) -> open',
		from: 'idle',
		event: 'tableOp',
		to: 'open',
		kind: 'ok',
		expectedError: 'ok',
	},
	{
		name: 'idle + tableOp (fault) -> open',
		from: 'idle',
		event: 'tableOp',
		to: 'open',
		kind: 'fault',
		expectedError: 'validation',
	},
	{
		name: 'idle + close -> closed',
		from: 'idle',
		event: 'close',
		to: 'closed',
		kind: 'ok',
		expectedError: 'ok',
	},
	{
		name: 'open + migrate -> open (conflict)',
		from: 'open',
		event: 'migrate',
		to: 'open',
		kind: 'ok',
		expectedError: 'conflict',
	},
	{
		name: 'open + close -> closed',
		from: 'open',
		event: 'close',
		to: 'closed',
		kind: 'ok',
		expectedError: 'ok',
	},
	{
		name: 'failed + open -> failed',
		from: 'failed',
		event: 'open',
		to: 'failed',
		kind: 'ok',
		expectedError: 'migration',
	},
	{
		name: 'failed + migrate (ok) -> open',
		from: 'failed',
		event: 'migrate',
		to: 'open',
		kind: 'ok',
		expectedError: 'ok',
	},
	{
		name: 'failed + close -> closed',
		from: 'failed',
		event: 'close',
		to: 'closed',
		kind: 'ok',
		expectedError: 'ok',
	},
	{
		name: 'closed + open -> closed',
		from: 'closed',
		event: 'open',
		to: 'closed',
		kind: 'ok',
		expectedError: 'closed',
	},
	{
		name: 'closed + migrate -> closed (conflict)',
		from: 'closed',
		event: 'migrate',
		to: 'closed',
		kind: 'ok',
		expectedError: 'conflict',
	},
	{
		name: 'closed + close -> closed',
		from: 'closed',
		event: 'close',
		to: 'closed',
		kind: 'ok',
		expectedError: 'ok',
	},
])

/**
 * Executes the representative `Database` lifecycle {@link StateScenario} suite through `executeScenarios`
 * on a real driver backend (`InMemoryDriver`, `JSONDriver`, or `SQLiteDriver`).
 *
 * @param driver - The storage driver backend to exercise
 */
export async function executeDatabaseLifecycleScenarios(
	driver: DatabaseMatrixDriver,
): Promise<void> {
	const teardown = createTeardown()
	const recorded = new Map<string, { error: string; state: DatabaseMatrixState }>()
	const scenarios: ReadonlyArray<
		StateScenario<DatabaseMatrixState, DatabaseMatrixEvent, DatabaseScenarioContext>
	> = DATABASE_SCENARIO_SPECS.map((spec) => ({
		transition: {
			name: spec.name,
			from: spec.from,
			event: spec.event,
			to: spec.to,
		},
		async arrange(): Promise<void> {},
		async act(context, event): Promise<void> {
			const error = await applyDatabaseLifecycleEvent(context.db, event, context.kind)
			const state = await observeDatabaseState(context.db, spec.from, event, error)
			recorded.set(spec.name, { error, state })
		},
		assert(_context, to): void {
			const seen = recorded.get(spec.name)
			if (seen === undefined) throw new Error(`Missing scenario record for ${spec.name}`)
			if (seen.state !== to) {
				throw new Error(`Expected state '${to}' but observed '${seen.state}' for ${spec.name}`)
			}
			if (seen.error !== spec.expectedError) {
				throw new Error(
					`Expected error '${spec.expectedError}' but observed '${seen.error}' for ${spec.name}`,
				)
			}
		},
	}))
	try {
		await executeScenarios(scenarios, async (scenario) => {
			const spec = DATABASE_SCENARIO_SPECS.find((each) => each.name === scenario.transition.name)
			if (spec === undefined) {
				throw new Error(`Unknown database scenario '${scenario.transition.name}'`)
			}
			const handle = createMatrixDriverHandle(driver)
			teardown.add(handle.cleanup)
			const db = await arrangeMatrixDatabase(spec.from, spec.event, spec.kind, handle)
			teardown.add(() => db.close())
			return {
				driver,
				kind: spec.kind,
				expectedError: spec.expectedError,
				handle,
				db,
			}
		})
	} finally {
		await teardown.destroy()
	}
}

/** Carries one live `Cursor` scenario outcome across `arrange`, `act`, and `assert`. */
export interface CursorScenarioContext {
	readonly from: CursorMatrixState
	readonly event: CursorMatrixEvent
	readonly scope: CursorMatrixScope
	readonly more: CursorMatrixMore
	readonly expectedError: string
}

interface CursorScenarioSpec {
	readonly name: string
	readonly from: CursorMatrixState
	readonly event: CursorMatrixEvent
	readonly to: CursorMatrixState
	readonly scope: CursorMatrixScope
	readonly more: CursorMatrixMore
	readonly expectedError: string
}

const CURSOR_SCENARIO_SPECS: readonly CursorScenarioSpec[] = Object.freeze([
	{
		name: 'positioned + next (more=yes) -> positioned',
		from: 'positioned',
		event: 'next',
		to: 'positioned',
		scope: 'active',
		more: 'yes',
		expectedError: 'ok',
	},
	{
		name: 'positioned + next (more=no) -> exhausted',
		from: 'positioned',
		event: 'next',
		to: 'exhausted',
		scope: 'active',
		more: 'no',
		expectedError: 'ok',
	},
	{
		name: 'positioned + update -> positioned',
		from: 'positioned',
		event: 'update',
		to: 'positioned',
		scope: 'active',
		more: 'yes',
		expectedError: 'ok',
	},
	{
		name: 'positioned + remove -> cleared',
		from: 'positioned',
		event: 'remove',
		to: 'cleared',
		scope: 'active',
		more: 'yes',
		expectedError: 'ok',
	},
	{
		name: 'cleared + next (more=yes) -> positioned',
		from: 'cleared',
		event: 'next',
		to: 'positioned',
		scope: 'active',
		more: 'yes',
		expectedError: 'ok',
	},
	{
		name: 'cleared + next (more=no) -> exhausted',
		from: 'cleared',
		event: 'next',
		to: 'exhausted',
		scope: 'active',
		more: 'no',
		expectedError: 'ok',
	},
	{
		name: 'positioned + next (settled) -> positioned (conflict)',
		from: 'positioned',
		event: 'next',
		to: 'positioned',
		scope: 'settled',
		more: 'yes',
		expectedError: 'conflict',
	},
	{
		name: 'exhausted + close (settled) -> closed',
		from: 'exhausted',
		event: 'close',
		to: 'closed',
		scope: 'settled',
		more: 'no',
		expectedError: 'ok',
	},
])

/**
 * Executes the representative `Cursor` lifecycle {@link StateScenario} suite through `executeScenarios`
 * over live `Database` transactions and cursors.
 */
export async function executeCursorLifecycleScenarios(): Promise<void> {
	const recorded = new Map<string, { readonly error: string; readonly to: CursorMatrixState }>()
	const scenarios: ReadonlyArray<
		StateScenario<CursorMatrixState, CursorMatrixEvent, CursorScenarioContext>
	> = CURSOR_SCENARIO_SPECS.map((spec) => ({
		transition: {
			name: spec.name,
			from: spec.from,
			event: spec.event,
			to: spec.to,
		},
		arrange(): void {},
		async act(context): Promise<void> {
			const observedCase = await runCursorMatrixSubject(
				context.from,
				context.event,
				context.scope,
				context.more,
			)
			const rawTo = observedCase.observed.to
			const rawError = observedCase.observed.error
			const to: CursorMatrixState =
				rawTo === 'positioned' || rawTo === 'cleared' || rawTo === 'exhausted' || rawTo === 'closed'
					? rawTo
					: spec.from
			recorded.set(spec.name, {
				to,
				error: typeof rawError === 'string' ? rawError : '',
			})
		},
		assert(_context, to): void {
			const seen = recorded.get(spec.name)
			if (seen === undefined) throw new Error(`Missing cursor scenario record for ${spec.name}`)
			if (seen.to !== to) {
				throw new Error(`Expected cursor state '${to}' but observed '${seen.to}' for ${spec.name}`)
			}
			if (seen.error !== spec.expectedError) {
				throw new Error(
					`Expected error '${spec.expectedError}' but observed '${seen.error}' for ${spec.name}`,
				)
			}
		},
	}))
	await executeScenarios(scenarios, (scenario) => {
		const spec = CURSOR_SCENARIO_SPECS.find((each) => each.name === scenario.transition.name)
		if (spec === undefined) {
			throw new Error(`Unknown cursor scenario '${scenario.transition.name}'`)
		}
		return {
			from: spec.from,
			event: spec.event,
			scope: spec.scope,
			more: spec.more,
			expectedError: spec.expectedError,
		}
	})
}

/** Lists the bounded TLA-ts concurrency specifications and their planted negative controls. */
export const TLA_CASES: readonly TLACase[] = Object.freeze([
	Object.freeze({
		name: 'cursorInitial',
		subjects: Object.freeze(['src/core/Cursor.ts']),
		deadlock: false,
		invariants: Object.freeze(['atMostOneInitialBypass', 'failedInitialStaysConsumed']),
		states: 18,
		controls: Object.freeze([
			Object.freeze({
				target: 'atMostOneInitialBypass',
				from: "if (state.initial === 'yes') {\n\t\tstate.initial = 'no'\n\t\tif (state.initialBypasses < 2) state.initialBypasses += 1\n\t\tstate.c1Phase = 'running'",
				to: "if (state.initial === 'yes') {\n\t\tif (state.initialBypasses < 2) state.initialBypasses += 1\n\t\tstate.c1Phase = 'running'",
			}),
			Object.freeze({
				target: 'failedInitialStaysConsumed',
				from: "state.failedBeforeRetry = 'yes'\n\tstate.c1Phase = 'failed'",
				to: "state.failedBeforeRetry = 'yes'\n\tstate.initial = 'yes'\n\tstate.c1Phase = 'failed'",
			}),
		]),
	}),
	Object.freeze({
		name: 'databaseContextLifecycle',
		subjects: Object.freeze(['src/core/DatabaseContext.ts']),
		deadlock: false,
		invariants: Object.freeze([
			'noEarlySecondClose',
			'noOpenAfterClose',
			'noReconcileAfterClose',
			'noTxEnterAfterAbort',
		]),
		states: 630,
		controls: Object.freeze([
			Object.freeze({
				target: 'noEarlySecondClose',
				from: "if (state.closing === 'draining') {\n\t\tstate.secondClose = 'waiting'\n\t\treturn\n\t}",
				to: "if (state.closing === 'draining') {\n\t\tstate.secondCloseFinishedAt = state.closing\n\t\tstate.secondClose = 'done'\n\t\treturn\n\t}",
			}),
			Object.freeze({
				target: 'noOpenAfterClose',
				from: "if (state.status === 'closed') {\n\t\tstate.openPhase = 'rejected'\n\t\treturn\n\t}",
				to: '',
			}),
			Object.freeze({
				target: 'noReconcileAfterClose',
				from: "if (state.status === 'closed') {\n\t\tstate.reconcilePhase = 'aborted'\n\t\treturn\n\t}",
				to: '',
			}),
			Object.freeze({
				target: 'noTxEnterAfterAbort',
				from: "export function finishConnect(): void {\n\tif (state.txPhase !== 'connecting') return\n\tif (state.txSignal === 'aborted') {\n\t\tstate.txPhase = 'aborted'\n\t\treturn\n\t}",
				to: "export function finishConnect(): void {\n\tif (state.txPhase !== 'connecting') return",
			}),
		]),
	}),
	Object.freeze({
		name: 'storageJournalClear',
		subjects: Object.freeze(['src/core/StorageJournal.ts']),
		deadlock: false,
		invariants: Object.freeze(['priorNeverSeesPostClear', 'restorePreservesPreTxRow']),
		states: 42,
		controls: Object.freeze([
			Object.freeze({
				target: 'priorNeverSeesPostClear',
				from: "if (state.writePhase === 'reading') return",
				to: '',
			}),
			Object.freeze({
				target: 'restorePreservesPreTxRow',
				from: "if (state.clearPhase !== 'captured') return\n\tif (state.writePhase === 'reading') return",
				to: "if (state.clearPhase !== 'captured') return",
			}),
		]),
	}),
	Object.freeze({
		name: 'scopedIteratorClose',
		subjects: Object.freeze(['src/core/ScopedIterator.ts']),
		deadlock: false,
		invariants: Object.freeze(['noSourceNextAfterClean', 'returnAtMostOnce']),
		states: 20,
		controls: Object.freeze([
			Object.freeze({
				target: 'noSourceNextAfterClean',
				from: "if (state.cleaned === 'yes') {\n\t\tstate.nextPhase = 'stopped'\n\t\treturn\n\t}",
				to: '',
			}),
			Object.freeze({
				target: 'returnAtMostOnce',
				from: "if (state.cleaned === 'yes') return\n\tstate.cleaned = 'yes'",
				to: "state.cleaned = 'yes'",
			}),
		]),
	}),
	Object.freeze({
		name: 'indexedDBDriverLifecycle',
		subjects: Object.freeze(['src/browser/drivers/IndexedDBDriver.ts']),
		deadlock: false,
		invariants: Object.freeze(['noStaleEpochPublish', 'noPublishWhileClosed']),
		states: 26,
		controls: Object.freeze([
			Object.freeze({
				target: 'noStaleEpochPublish',
				from: "if (state.epoch !== state.open1Epoch) {\n\t\tstate.open1Phase = 'aborted'\n\t\treturn\n\t}",
				to: '',
			}),
			Object.freeze({
				target: 'noPublishWhileClosed',
				from: "if (state.epoch < 3) state.epoch += 1\n\tstate.closed = 'yes'",
				to: "state.closed = 'yes'",
			}),
		]),
	}),
	Object.freeze({
		name: 'jsonDriverQueue',
		subjects: Object.freeze(['src/server/drivers/JSONDriver.ts']),
		deadlock: false,
		invariants: Object.freeze(['noConcurrentWriters', 'noRootDuringTx', 'noCommitAfterPreAbort']),
		states: 32,
		controls: Object.freeze([
			Object.freeze({
				target: 'noConcurrentWriters',
				from: "if (state.txPhase !== 'queued') return\n\tif (state.chainBusy === 'yes') return",
				to: "if (state.txPhase !== 'queued') return",
			}),
			Object.freeze({
				target: 'noRootDuringTx',
				from: "if (state.writePhase !== 'queued') return\n\tif (state.chainBusy === 'yes') return",
				to: "if (state.writePhase !== 'queued') return",
			}),
			Object.freeze({
				target: 'noCommitAfterPreAbort',
				from: "if (state.writeSignal === 'aborted') {\n\t\tstate.writePhase = 'aborted'\n\t\treturn\n\t}",
				to: '',
			}),
		]),
	}),
])
