import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import * as https from 'node:https';
import * as path from 'node:path';
import * as vscode from 'vscode';

interface BuildConfigInput {
    id: string;
    displayName?: string;
    projectPath: string;
    buildCommand: string;
    timeDelay: number;
}

interface PromptSettings {
    jiraSystemInstruction: string;
    jiraPromptTemplate: string;
    reviewSystemInstruction: string;
    reviewPromptTemplate: string;
}

interface GitBranchSettings {
    dev: string;
    stage: string;
    uat: string;
    master: string;
}

interface JiraConfigInput {
    siteUrl: string;
    email: string;
    token?: string;
}

interface JiraConfigState {
    siteUrl: string;
    email: string;
    hasToken: boolean;
}

interface BranchDiffResult {
    branch: string;
    nameStatus: string;
    diff: string;
    error?: string;
}

interface PromptRunResult {
    text: string;
    modelLabel: string;
}

interface BridgeRequest {
    type: 'bridgeRequest';
    requestId: string;
    method: 'getState' | 'saveBuildConfigs' | 'savePromptSettings' | 'saveJiraConfig' | 'connectJira' | 'copyToClipboard' | 'selectProjectPath' | 'runBuilds' | 'runBuildRow' | 'generateJira' | 'reviewChanges' | 'runGitAction' | 'saveGitBranchSettings' | 'revertGitCommit';
    payload: Record<string, unknown>;
}

const VIEW_CONTAINER_ID = 'qmDevToolSidebar';
const VIEW_ID = 'qmDevToolSidebarView';

const DEFAULT_GIT_BRANCH_SETTINGS: GitBranchSettings = {
    dev: 'develop',
    stage: 'stage',
    uat: 'UAT',
    master: 'master'
};

const DEFAULT_PROMPTS: PromptSettings = {
    jiraSystemInstruction:
        'You are an expert technical documentation assistant inside QM Dev Tool. Analyze local git diffs and user Jira context to generate structured implementation and impact analysis.',
    jiraPromptTemplate: `Here is the card/ticket description for context:
<INSERT_JIRA_CARD_CONTEXT>

I need Technical Implementation and Impact Analysis for the following branches compared to master:
<INSERT_BRANCHES>

Use git outputs provided below to analyze only these branches.

<INSERT_GIT_DIFF_OUTPUT>

For each branch provide:

Technical Implementation - list every changed file, what changed, and why.
Impact Analysis - runtime impact, affected themes/inventory, URL params, dependencies, flags, breaking changes, fixes.`,
    reviewSystemInstruction:
        'You are a Lead/Senior Engineer reviewing user changes. Use the complete current contents of changed files to verify imports, declarations, types, and project patterns. Report only issues caused by or affected by the current changes; do not report unrelated legacy issues.',
    reviewPromptTemplate: `Act as a Lead/Senior Engineer and review ONLY the code changes I made.

First understand project patterns and conventions in context.

Check for:
- Bugs and incorrect logic
- Null / undefined / missing data
- Empty values and invalid inputs
- Duplicate data, requests, events, or logic
- Edge cases and boundaries
- Async/API issues and error handling
- State management problems
- Type-safety issues
- Security issues
- Performance problems
- Memory leaks / cleanup issues
- Regressions
- Unnecessary complexity

Review context includes the complete current contents of every changed file, followed by the focused diff. Use the full file contents to verify whether symbols, constants, imports, types, and helper functions already exist before reporting an issue.

Diff context:
<INSERT_GIT_DIFF_OUTPUT>

For each issue provide:
1. Severity: CRITICAL/HIGH/MEDIUM/LOW
2. File and location
3. What is wrong
4. Real edge case
5. Recommended fix

Then provide:
- Overall verdict: APPROVE / APPROVE WITH COMMENTS / REQUEST CHANGES
- Top 3 priorities
- What was done well`
};

const DEFAULT_CONFIGS: BuildConfigInput[] = [
    {
        id: 'cfg-1',
        displayName: 'Project 1',
        projectPath: 'C:\\',
        buildCommand: 'npm run build',
        timeDelay: 0
    }
];

const QUICK_CHECKLIST_BLOCK = [
    '### Quick Checklist',
    '',
    '- Jira description completed with Acceptance Criteria, Technical Implementation, and Impact Analysis.',
    '- Lead/Reviewer approved the description.',
    '- Development completed based on the approved description.',
    '- Local/dev testing screenshots attached.',
    '- PR created, reviewed, and approved.',
    '- Peer testing completed on Staging with screenshots attached.',
    '- PM confirmed readiness for production deployment.',
    '- Lead tagged for final deployment handover.'
].join( '\n' );

export function activate( context: vscode.ExtensionContext ) {
    const provider = new QmDevToolWebviewProvider( context );
    const openSidebarCommand = vscode.commands.registerCommand( 'qmDevTool.openSidebar', async () => {
        await vscode.commands.executeCommand( `${VIEW_CONTAINER_ID}.focus` );
    } );

    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider( VIEW_ID, provider, {
            webviewOptions: { retainContextWhenHidden: true }
        } ),
        openSidebarCommand
    );
}

export function deactivate() {
    // no-op
}

class QmDevToolWebviewProvider implements vscode.WebviewViewProvider {
    private view?: vscode.WebviewView;
    private gitTerminal?: vscode.Terminal;
    private gitTerminalRoot?: string;
    private buildTerminal?: vscode.Terminal;
    private buildTerminalRoot?: string;

    constructor( private readonly context: vscode.ExtensionContext ) { }

    resolveWebviewView( webviewView: vscode.WebviewView ): void {
        this.view = webviewView;

        webviewView.webview.options = {
            enableScripts: true
        };

        webviewView.webview.html = this.getWebviewHtml( webviewView.webview );

        webviewView.webview.onDidReceiveMessage( async ( message: BridgeRequest ) => {
            if ( message?.type !== 'bridgeRequest' ) return;

            try {
                switch ( message.method ) {
                    case 'getState': {
                        const data = {
                            buildConfigs: this.getBuildConfigs(),
                            promptSettings: this.getPromptSettings(),
                            jiraConfig: await this.getJiraConfigState(),
                            gitBranchSettings: this.getGitBranchSettings()
                        };
                        this.reply( message.requestId, true, data );
                        break;
                    }
                    case 'saveBuildConfigs': {
                        const configs = Array.isArray( message.payload.configs )
                            ? ( message.payload.configs as BuildConfigInput[] )
                            : [];
                        await this.context.globalState.update( 'qmBuildConfigs', configs );
                        this.reply( message.requestId, true, { saved: true } );
                        break;
                    }
                    case 'savePromptSettings': {
                        const settings = message.payload.settings as PromptSettings;
                        await this.context.globalState.update( 'qmPromptSettings', settings );
                        this.reply( message.requestId, true, { saved: true } );
                        break;
                    }
                    case 'saveJiraConfig': {
                        const config = ( message.payload.config || {} ) as JiraConfigInput;
                        await this.saveJiraConfig( config );
                        this.reply( message.requestId, true, { saved: true } );
                        break;
                    }
                    case 'connectJira': {
                        const cardLink = this.readString( message.payload.cardLink, '' );
                        const data = await this.connectJiraInteractive( cardLink );
                        this.reply( message.requestId, true, data );
                        break;
                    }
                    case 'copyToClipboard': {
                        const text = this.readString( message.payload.text, '' );
                        if ( !text.trim() ) {
                            throw new Error( 'Nothing to copy.' );
                        }
                        await vscode.env.clipboard.writeText( text );
                        this.reply( message.requestId, true, { copied: true } );
                        break;
                    }
                    case 'selectProjectPath': {
                        const currentPath = this.readString( message.payload.currentPath, '' );
                        const selected = await vscode.window.showOpenDialog( {
                            canSelectFiles: false,
                            canSelectFolders: true,
                            canSelectMany: false,
                            defaultUri: currentPath ? vscode.Uri.file( currentPath ) : undefined,
                            openLabel: 'Select Project Folder'
                        } );
                        this.reply( message.requestId, true, { path: selected?.[0]?.fsPath || '' } );
                        break;
                    }
                    case 'saveGitBranchSettings': {
                        const settings = this.normalizeGitBranchSettings( message.payload.settings );
                        await this.context.globalState.update( 'qmGitBranchSettings', settings );
                        this.reply( message.requestId, true, { saved: true, settings } );
                        break;
                    }
                    case 'runGitAction': {
                        const action = this.readString( message.payload.action, '' );
                        const commitMessage = this.readString( message.payload.commitMessage, '' );
                        const target = this.readString( message.payload.target, '' );
                        const data = await this.runGitAction( action, commitMessage, target );
                        this.reply( message.requestId, true, data );
                        break;
                    }
                    case 'revertGitCommit': {
                        const commitId = this.readString( message.payload.commitId, '' );
                        const branchName = this.readString( message.payload.branchName, '' );
                        const data = await this.revertGitCommit( commitId, branchName );
                        this.reply( message.requestId, true, data );
                        break;
                    }
                    case 'runBuilds': {
                        const configs = Array.isArray( message.payload.configs )
                            ? ( message.payload.configs as BuildConfigInput[] )
                            : [];
                        const mode = this.readString( message.payload.mode, 'cmd' );
                        const data = await this.runBuilds( configs, mode );
                        this.reply( message.requestId, true, data );
                        break;
                    }
                    case 'runBuildRow': {
                        const cfg = ( message.payload.config || {} ) as BuildConfigInput;
                        const row = Number.isFinite( message.payload.row as number ) ? ( message.payload.row as number ) : 1;
                        const mode = this.readString( message.payload.mode, 'cmd' );
                        const data = await this.runBuildRow( cfg, row, mode );
                        this.reply( message.requestId, true, data );
                        break;
                    }
                    case 'generateJira': {
                        const cardContext = this.readString( message.payload.cardContext, '' );
                        const branchesInput = this.readString( message.payload.branches, 'HEAD' );
                        const cardLink = this.readString( message.payload.cardLink, '' );
                        const data = await this.generateJira( cardContext, branchesInput, cardLink );
                        this.reply( message.requestId, true, data );
                        break;
                    }
                    case 'reviewChanges': {
                        const data = await this.reviewChanges();
                        this.reply( message.requestId, true, data );
                        break;
                    }
                    default:
                        this.reply( message.requestId, false, undefined, 'Unsupported method.' );
                }
            } catch ( error: any ) {
                this.reply( message.requestId, false, undefined, error.message || 'Unknown error' );
            }
        } );
    }

    private reply( requestId: string, ok: boolean, data?: unknown, error?: string ): void {
        this.view?.webview.postMessage( { type: 'bridgeResponse', requestId, ok, data, error } );
    }

    private getBuildConfigs(): BuildConfigInput[] {
        return this.context.globalState.get<BuildConfigInput[]>( 'qmBuildConfigs', DEFAULT_CONFIGS );
    }

    private getPromptSettings(): PromptSettings {
        return this.context.globalState.get<PromptSettings>( 'qmPromptSettings', DEFAULT_PROMPTS );
    }

    private getGitBranchSettings(): GitBranchSettings {
        return this.normalizeGitBranchSettings( this.context.globalState.get<Partial<GitBranchSettings>>( 'qmGitBranchSettings', DEFAULT_GIT_BRANCH_SETTINGS ) );
    }

    private normalizeGitBranchSettings( value: unknown ): GitBranchSettings {
        const input = ( value || {} ) as Partial<GitBranchSettings>;
        return {
            dev: this.normalizeBranchName( input.dev, DEFAULT_GIT_BRANCH_SETTINGS.dev ),
            stage: this.normalizeBranchName( input.stage, DEFAULT_GIT_BRANCH_SETTINGS.stage ),
            uat: this.normalizeBranchName( input.uat, DEFAULT_GIT_BRANCH_SETTINGS.uat ),
            master: this.normalizeBranchName( input.master, DEFAULT_GIT_BRANCH_SETTINGS.master )
        };
    }

    private normalizeBranchName( value: unknown, fallback: string ): string {
        const name = this.readString( value, '' ).trim();
        if ( !name || !/^[A-Za-z0-9._/-]+$/.test( name ) || name.startsWith( '/' ) || name.endsWith( '/' ) ) {
            return fallback;
        }
        return name;
    }

    private quoteGitArgument( value: string ): string {
        return `"${value.replaceAll( '"', '\\"' )}"`;
    }

    private quotePowerShellArgument( value: string ): string {
        return `'${value.replaceAll( "'", "''" )}'`;
    }

    private getGitTerminal( workspaceRoot: string ): vscode.Terminal {
        if ( this.gitTerminal && this.gitTerminalRoot !== workspaceRoot ) {
            this.gitTerminal.dispose();
            this.gitTerminal = undefined;
        }
        if ( !this.gitTerminal || this.gitTerminal.exitStatus !== undefined ) {
            this.gitTerminal = vscode.window.createTerminal( {
                name: 'QM Dev Tool Git',
                cwd: vscode.Uri.file( workspaceRoot ),
                shellPath: process.platform === 'win32' ? 'powershell.exe' : undefined
            } );
            this.gitTerminalRoot = workspaceRoot;
        }
        this.gitTerminal.show( true );
        return this.gitTerminal;
    }

    private async runGitAction( action: string, commitMessage: string, target: string ): Promise<{ message: string }> {
        const workspaceRoot = this.getWorkspaceRoot();
        const terminal = this.getGitTerminal( workspaceRoot );

        if ( action === 'add' ) {
            terminal.sendText( 'git add -A', true );
            return { message: 'Git add command sent to the integrated terminal.' };
        }
        if ( action === 'discardStaged' ) {
            terminal.sendText( 'git restore --staged .', true );
            return { message: 'Unstage command sent to the integrated terminal.' };
        }
        if ( action === 'discardAll' ) {
            terminal.sendText( 'git reset --hard HEAD', true );
            return { message: 'Discard all command sent to the integrated terminal.' };
        }
        if ( action === 'status' ) {
            terminal.sendText( 'git status --short --branch', true );
            return { message: 'Git status command sent to the integrated terminal.' };
        }
        if ( action === 'mergeAbort' ) {
            terminal.sendText( 'git merge --abort', true );
            return { message: 'Merge abort command sent to the integrated terminal.' };
        }
        if ( action === 'pull' ) {
            terminal.sendText( 'git pull', true );
            return { message: 'Git pull command sent to the integrated terminal.' };
        }
        if ( action === 'commit' ) {
            const message = commitMessage.trim();
            if ( !message ) throw new Error( 'Enter a commit message first.' );
            terminal.sendText( `git commit -m ${this.quotePowerShellArgument( message )}`, true );
            return { message: 'Git commit command sent to the integrated terminal.' };
        }
        if ( action === 'push' ) {
            terminal.sendText( 'git push', true );
            return { message: 'Git push command sent to the integrated terminal.' };
        }
        if ( action === 'merge' ) {
            const settings = this.getGitBranchSettings();
            const branchTarget = this.normalizeBranchName( target, '' );
            if ( !branchTarget || !Object.values( settings ).includes( branchTarget ) ) {
                throw new Error( 'Choose a configured target branch.' );
            }
            const targetArg = this.quotePowerShellArgument( branchTarget );
            terminal.sendText( `$currentBranch = (git branch --show-current).Trim(); if ($currentBranch -eq ${targetArg}) { throw 'Current branch is already the target branch.' }; git checkout ${targetArg}; if ($LASTEXITCODE -ne 0) { throw 'Could not switch to the target branch.' }; git pull; if ($LASTEXITCODE -ne 0) { throw 'Git pull failed. You are still on the target branch.' }; git merge $currentBranch; if ($LASTEXITCODE -eq 0) { git checkout $currentBranch; Write-Host "Merge completed. Returned to $currentBranch. Commit and push manually when ready." } else { Write-Host "Merge conflict detected. Resolve it manually on ${branchTarget}. The terminal remains on the target branch." }`, true );
            return { message: 'Checkout, pull, and merge commands sent. The branch returns only when the merge succeeds; conflicts remain on the target branch for manual resolution.' };
        }

        if ( action === 'mergeMaster' ) {
            const masterBranch = this.getGitBranchSettings().master;
            const masterArg = this.quotePowerShellArgument( masterBranch );
            terminal.sendText( `$currentBranch = (git branch --show-current).Trim(); if ($currentBranch -eq ${masterArg}) { throw 'Current branch is already the master branch.' }; git checkout ${masterArg}; if ($LASTEXITCODE -ne 0) { throw 'Could not switch to master.' }; git pull; if ($LASTEXITCODE -ne 0) { throw 'Master pull failed. You are still on master.' }; git checkout $currentBranch; if ($LASTEXITCODE -ne 0) { throw 'Could not return to the current branch.' }; git merge ${masterArg}; if ($LASTEXITCODE -eq 0) { Write-Host "Master merge completed on $currentBranch. Commit and push manually when ready." } else { Write-Host "Merge conflict detected. Resolve it manually on $currentBranch." }`, true );
            return { message: 'Master checkout, pull, and merge commands sent. Commit and push remain manual.' };
        }

        throw new Error( 'Unsupported Git action.' );
    }

    private async revertGitCommit( commitId: string, branchName: string ): Promise<{ message: string }> {
        const normalizedCommitId = commitId.trim();
        if ( !/^[0-9a-f]{7,40}$/i.test( normalizedCommitId ) ) {
            throw new Error( 'Enter a valid commit ID using 7 to 40 hexadecimal characters.' );
        }

        const targetBranch = this.normalizeBranchName( branchName, '' );
        if ( !targetBranch ) throw new Error( 'Enter a valid branch name.' );

        const workspaceRoot = this.getWorkspaceRoot();
        const terminal = this.getGitTerminal( workspaceRoot );
        const commitArg = this.quotePowerShellArgument( normalizedCommitId );
        const branchArg = this.quotePowerShellArgument( targetBranch );

        terminal.sendText( `$currentBranch = (git branch --show-current).Trim(); if (-not $currentBranch) { throw 'Could not determine the current branch.' }; git checkout ${branchArg}; if ($LASTEXITCODE -ne 0) { throw 'Could not switch to the requested branch.' }; git pull; if ($LASTEXITCODE -ne 0) { throw 'Git pull failed. You are still on the requested branch.' }; git revert ${commitArg}; if ($LASTEXITCODE -eq 0) { git checkout $currentBranch; Write-Host "Revert completed on ${targetBranch}. Returned to $currentBranch. Push manually when ready." } else { Write-Host "Revert conflict detected on ${targetBranch}. Resolve it manually. The terminal remains on the requested branch." }`, true );
        return { message: 'Checkout, pull, and revert commands sent to the integrated terminal. Push remains manual; conflicts stay on the requested branch.' };
    }

    private async getJiraConfigState(): Promise<JiraConfigState> {
        const siteUrl = this.context.globalState.get<string>( 'qmJiraSiteUrl', '' );
        const email = this.context.globalState.get<string>( 'qmJiraEmail', '' );
        const token = await this.context.secrets.get( 'qmJiraApiToken' );
        return { siteUrl, email, hasToken: Boolean( token ) };
    }

    private async saveJiraConfig( config: JiraConfigInput ): Promise<void> {
        const siteUrl = this.normalizeSiteUrl( config.siteUrl || '' );
        const email = this.normalizeJiraEmail( config.email || '' );
        await this.context.globalState.update( 'qmJiraSiteUrl', siteUrl );
        await this.context.globalState.update( 'qmJiraEmail', email );

        // Empty token means "leave existing token unchanged".
        if ( typeof config.token === 'string' && config.token.trim() ) {
            await this.context.secrets.store( 'qmJiraApiToken', config.token.trim() );
        }
    }

    private async connectJiraInteractive( cardLink: string ): Promise<JiraConfigState> {
        const previous = await this.getJiraConfigState();
        const detectedSite = this.tryExtractSiteFromCardLink( cardLink );
        const defaultSite = detectedSite || previous.siteUrl || '';

        const siteUrlInput = await vscode.window.showInputBox( {
            title: 'Connect Jira',
            prompt: 'Enter Jira site URL (example: https://your-domain.atlassian.net)',
            value: defaultSite,
            ignoreFocusOut: true
        } );
        if ( siteUrlInput === undefined ) {
            throw new Error( 'Jira connection cancelled.' );
        }

        const siteUrl = this.normalizeSiteUrl( siteUrlInput );
        if ( !siteUrl ) {
            throw new Error( 'Jira site URL is required.' );
        }

        const tokenHelp = await vscode.window.showInformationMessage(
            'Need a Jira API token? Open Atlassian token page.',
            'Open Token Page',
            'Skip'
        );
        if ( tokenHelp === 'Open Token Page' ) {
            await vscode.env.openExternal( vscode.Uri.parse( 'https://id.atlassian.com/manage-profile/security/api-tokens' ) );
        }

        const emailInput = await vscode.window.showInputBox( {
            title: 'Connect Jira',
            prompt: 'Enter Jira account email',
            value: previous.email || '',
            ignoreFocusOut: true
        } );
        if ( emailInput === undefined ) {
            throw new Error( 'Jira connection cancelled.' );
        }

        const normalizedEmail = this.normalizeJiraEmail( emailInput );
        if ( !normalizedEmail ) {
            throw new Error( 'Enter a valid Jira account email.' );
        }

        const tokenInput = await vscode.window.showInputBox( {
            title: 'Connect Jira',
            prompt: previous.hasToken
                ? 'Enter new Jira API token (leave blank to keep existing token)'
                : 'Enter Jira API token',
            password: true,
            ignoreFocusOut: true
        } );
        if ( tokenInput === undefined ) {
            throw new Error( 'Jira connection cancelled.' );
        }

        const existingToken = ( await this.context.secrets.get( 'qmJiraApiToken' ) ) || '';
        const effectiveToken = tokenInput.trim() || existingToken;
        if ( !effectiveToken ) {
            throw new Error( 'Jira API token is required for first-time connection.' );
        }

        await this.verifyJiraCredentials( siteUrl, normalizedEmail, effectiveToken );

        await this.saveJiraConfig( {
            siteUrl,
            email: normalizedEmail,
            token: tokenInput
        } );

        return this.getJiraConfigState();
    }

    private getWebviewHtml( webview: vscode.Webview ): string {
        const nonce = this.makeNonce();
        const csp = [
            "default-src 'none'",
            `style-src ${webview.cspSource} 'unsafe-inline'`,
            `script-src 'nonce-${nonce}'`
        ].join( '; ' );
        const htmlPath = path.join( this.context.extensionPath, 'extension', 'webview', 'index.html' );
        let html = fs.readFileSync( htmlPath, 'utf8' );
        html = html.replace( '__CSP__', csp ).replace( '__NONCE__', nonce );
        return html;
    }

    private runCommand( command: string, cwd = process.cwd() ): Promise<string> {
        return new Promise( ( resolve, reject ) => {
            cp.exec( command, { cwd, maxBuffer: 10 * 1024 * 1024 }, ( error, stdout, stderr ) => {
                if ( error ) {
                    reject( new Error( stderr || error.message ) );
                    return;
                }
                resolve( stdout );
            } );
        } );
    }

    private getWorkspaceRoot(): string {
        const folders = vscode.workspace.workspaceFolders;
        if ( !folders || folders.length === 0 ) throw new Error( 'Open a workspace folder first.' );
        return folders[0].uri.fsPath;
    }

    private sanitizeForCmd( input: string ): string {
        return input.replaceAll( '"', '""' ).trim();
    }

    private normalizeProjectPath( input: string ): string {
        const trimmed = input.trim();

        // Handle pasted values like: "Project path D:\repo\app"
        const withoutLabel = trimmed.replace( /^project\s*path\s*[:-]?\s*/i, '' );

        // Strip surrounding quotes if present
        if (
            ( withoutLabel.startsWith( '"' ) && withoutLabel.endsWith( '"' ) ) ||
            ( withoutLabel.startsWith( "'" ) && withoutLabel.endsWith( "'" ) )
        ) {
            return withoutLabel.slice( 1, -1 ).trim();
        }

        return withoutLabel;
    }

    private readString( value: unknown, fallback: string ): string {
        return typeof value === 'string' ? value : fallback;
    }

    private normalizeSiteUrl( siteUrl: string ): string {
        const trimmed = siteUrl.trim();
        if ( !trimmed ) return '';
        return trimmed.replace( /\/+$/, '' );
    }

    private normalizeJiraEmail( input: string ): string {
        const trimmed = ( input || '' ).trim();
        if ( !trimmed ) return '';

        // Accept entries like "Name name@company.com" or "Name <name@company.com>".
        const matches = trimmed.match( /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/ig );
        if ( !matches || matches.length === 0 ) return '';
        return matches[matches.length - 1].toLowerCase();
    }

    private buildJiraHeaders( email: string, token: string ): Record<string, string> {
        const headers: Record<string, string> = { Accept: 'application/json' };
        const auth = Buffer.from( `${email}:${token}` ).toString( 'base64' );
        headers.Authorization = `Basic ${auth}`;
        return headers;
    }

    private async verifyJiraCredentials( siteUrl: string, email: string, token: string ): Promise<void> {
        const headers = this.buildJiraHeaders( email, token );
        const attempts = [
            `${siteUrl}/rest/api/3/myself`,
            `${siteUrl}/rest/api/2/myself`
        ];

        let lastError = '';
        for ( const url of attempts ) {
            try {
                await this.requestJson( url, headers );
                return;
            } catch ( error: any ) {
                lastError = error?.message || 'Unknown Jira auth error.';
            }
        }

        const status = ( lastError.match( /^JIRA_HTTP_(\d+):/ ) || [] )[1] || 'unknown';
        throw new Error(
            `Jira connection failed (${status}). Verify Jira email/token and ensure the token belongs to the same Atlassian account.`
        );
    }

    private extractJiraIssueKey( value: string ): string {
        const fromBrowse = value.match( /\/browse\/([A-Za-z][A-Za-z0-9_]+-\d+)/i );
        if ( fromBrowse?.[1] ) {
            return fromBrowse[1].toUpperCase();
        }

        const match = value.match( /([A-Za-z][A-Za-z0-9_]+-\d+)/ );
        if ( !match ) throw new Error( 'Could not detect Jira issue key in the provided card link.' );
        return match[1].toUpperCase();
    }

    private tryExtractSiteFromCardLink( cardLink: string ): string {
        const input = ( cardLink || '' ).trim();
        if ( !input ) return '';
        try {
            const parsed = new URL( input );
            return this.normalizeSiteUrl( `${parsed.protocol}//${parsed.host}` );
        } catch {
            return '';
        }
    }

    private extractJiraDescriptionText( node: any ): string {
        const chunks: string[] = [];

        const walk = ( current: any ) => {
            if ( !current ) return;
            if ( typeof current === 'string' ) {
                chunks.push( current );
                return;
            }

            if ( typeof current.text === 'string' ) {
                chunks.push( current.text );
            }

            if ( Array.isArray( current.content ) ) {
                for ( const child of current.content ) walk( child );
            }

            if ( current.type === 'paragraph' || current.type === 'heading' ) {
                chunks.push( '\n' );
            }
        };

        walk( node );
        return chunks.join( '' ).replace( /\n{3,}/g, '\n\n' ).trim();
    }

    private requestJson( url: string, headers: Record<string, string> ): Promise<any> {
        return new Promise( ( resolve, reject ) => {
            const req = https.request( url, { method: 'GET', headers }, ( res ) => {
                let body = '';
                res.setEncoding( 'utf8' );
                res.on( 'data', ( chunk ) => {
                    body += chunk;
                } );
                res.on( 'end', () => {
                    const status = res.statusCode || 0;
                    if ( status < 200 || status >= 300 ) {
                        reject( new Error( `JIRA_HTTP_${status}:${body.slice( 0, 500 )}` ) );
                        return;
                    }

                    try {
                        resolve( body ? JSON.parse( body ) : {} );
                    } catch {
                        reject( new Error( 'Failed to parse Jira API response.' ) );
                    }
                } );
            } );

            req.on( 'error', ( error ) => reject( error ) );
            req.end();
        } );
    }

    private async fetchJiraIssue( siteUrl: string, issueKey: string, headers: Record<string, string> ): Promise<any> {
        const attempts = [
            `${siteUrl}/rest/api/3/issue/${encodeURIComponent( issueKey )}?fields=summary,description`,
            `${siteUrl}/rest/api/2/issue/${encodeURIComponent( issueKey )}?fields=summary,description`
        ];

        let lastError = '';
        for ( const url of attempts ) {
            try {
                return await this.requestJson( url, headers );
            } catch ( error: any ) {
                lastError = error?.message || 'Unknown Jira API error.';
            }
        }

        throw new Error( lastError || 'Jira API request failed.' );
    }

    private async fetchJiraCardContext( cardLink: string ): Promise<string> {
        const link = this.readString( cardLink, '' ).trim();
        if ( !link ) return '';

        let parsed: URL;
        try {
            parsed = new URL( link );
        } catch {
            throw new Error( 'Invalid Jira card link.' );
        }

        const issueKey = this.extractJiraIssueKey( link );
        const config = await this.getJiraConfigState();
        const siteUrl = this.normalizeSiteUrl( config.siteUrl || `${parsed.protocol}//${parsed.host}` );
        if ( !siteUrl ) throw new Error( 'Jira site URL is required. Set it in Prompt settings.' );

        const email = this.normalizeJiraEmail( config.email );
        const token = ( await this.context.secrets.get( 'qmJiraApiToken' ) ) || '';
        if ( !email || !token ) {
            throw new Error( 'Jira connection is incomplete. Click Connect Jira and provide valid email/token.' );
        }
        const headers = this.buildJiraHeaders( email, token );

        let issue: any;
        try {
            issue = await this.fetchJiraIssue( siteUrl, issueKey, headers );
        } catch ( error: any ) {
            const rawMessage = error?.message || '';
            const httpStatusMatch = rawMessage.match( /^JIRA_HTTP_(\d+):/ );
            if ( httpStatusMatch ) {
                const statusCode = httpStatusMatch[1];
                throw new Error(
                    `Jira API request failed (${statusCode}). Check issue key (${issueKey}), site URL (${siteUrl}), and access/token permissions for this ticket.`
                );
            }
            throw new Error( `Jira request failed for ${issueKey} at ${siteUrl}. ${rawMessage}` );
        }
        const summary = this.readString( issue?.fields?.summary, '' ).trim();
        const descriptionNode = issue?.fields?.description;
        const description =
            typeof descriptionNode === 'string'
                ? descriptionNode.trim()
                : this.extractJiraDescriptionText( descriptionNode );

        return [
            `Jira Card: ${issueKey}`,
            summary ? `Summary: ${summary}` : 'Summary: (empty)',
            '',
            'Description:',
            description || '(empty)'
        ].join( '\n' );
    }

    private makeNonce(): string {
        const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
        let nonce = '';
        for ( let i = 0; i < 16; i += 1 ) nonce += chars.charAt( Math.floor( Math.random() * chars.length ) );
        return nonce;
    }

    private prepareBuildLaunch( cfg: BuildConfigInput, row: number ): { command?: string; error?: string } {
        const normalizedPath = this.normalizeProjectPath( cfg.projectPath || '' );
        const projectPath = this.sanitizeForCmd( normalizedPath );
        const buildCommand = this.sanitizeForCmd( cfg.buildCommand || '' );
        const delay = Number.isFinite( cfg.timeDelay ) ? Math.max( 0, Math.floor( cfg.timeDelay ) ) : 0;

        if ( !projectPath || !buildCommand ) {
            return { error: `Row ${row}: Project path or build command is empty.` };
        }

        if ( !fs.existsSync( projectPath ) ) {
            return { error: `Row ${row}: Project path not found -> ${projectPath}` };
        }

        const delayPart = delay > 0 ? `timeout /t ${delay} /nobreak >nul && ` : '';
        const command = `cmd.exe /d /c start "Build ${row}" cmd.exe /k "cd /d ""${projectPath}"" && ${delayPart}${buildCommand}"`;

        return { command };
    }

    private getBuildTerminal( workspaceRoot: string ): vscode.Terminal {
        if ( this.buildTerminal && this.buildTerminalRoot !== workspaceRoot ) {
            this.buildTerminal.dispose();
            this.buildTerminal = undefined;
        }
        if ( !this.buildTerminal || this.buildTerminal.exitStatus !== undefined ) {
            this.buildTerminal = vscode.window.createTerminal( {
                name: 'QM Dev Tool Build',
                cwd: vscode.Uri.file( workspaceRoot ),
                shellPath: process.platform === 'win32' ? 'powershell.exe' : undefined
            } );
            this.buildTerminalRoot = workspaceRoot;
        }
        this.buildTerminal.show( true );
        return this.buildTerminal;
    }

    private createParallelBuildTerminal( workspaceRoot: string, row: number ): vscode.Terminal {
        const terminal = vscode.window.createTerminal( {
            name: `QM Dev Tool Build ${row}`,
            cwd: vscode.Uri.file( workspaceRoot ),
            shellPath: process.platform === 'win32' ? 'powershell.exe' : undefined
        } );
        terminal.show( false );
        return terminal;
    }

    private prepareTerminalBuild( cfg: BuildConfigInput, row: number ): { command?: string; error?: string } {
        const projectPath = this.normalizeProjectPath( cfg.projectPath || '' );
        const buildCommand = ( cfg.buildCommand || '' ).trim();
        const delay = Number.isFinite( cfg.timeDelay ) ? Math.max( 0, Math.floor( cfg.timeDelay ) ) : 0;

        if ( !projectPath || !buildCommand ) {
            return { error: `Row ${row}: Project path or build command is empty.` };
        }
        if ( !fs.existsSync( projectPath ) ) {
            return { error: `Row ${row}: Project path not found -> ${projectPath}` };
        }

        const delayPart = delay > 0 ? `; Start-Sleep -Seconds ${delay}` : '';
        return {
            command: `Write-Host "Build ${row}: ${projectPath}"; Push-Location -LiteralPath ${this.quotePowerShellArgument( projectPath )}; try {${delayPart}; ${buildCommand} } finally { Pop-Location }`
        };
    }

    private async runBuildRow( cfg: BuildConfigInput, row: number, mode: string ) {
        const workspaceRoot = this.getWorkspaceRoot();
        const launch = mode === 'terminal' ? this.prepareTerminalBuild( cfg, row ) : this.prepareBuildLaunch( cfg, row );
        if ( launch.error || !launch.command ) {
            return {
                launchedCount: 0,
                total: 1,
                failedRows: [row],
                failedDetails: [launch.error || `Row ${row}: Failed to prepare command.`]
            };
        }

        try {
            if ( mode === 'terminal' ) {
                this.getBuildTerminal( workspaceRoot ).sendText( launch.command, true );
            } else {
                await this.runCommand( launch.command );
            }
            return { launchedCount: 1, total: 1, failedRows: [], failedDetails: [] };
        } catch ( error: any ) {
            return {
                launchedCount: 0,
                total: 1,
                failedRows: [row],
                failedDetails: [`Row ${row}: ${error?.message || 'Failed to launch command.'}`]
            };
        }
    }

    private async runBuilds( configs: BuildConfigInput[], mode: string ) {
        if ( !Array.isArray( configs ) || configs.length === 0 ) {
            throw new Error( 'No build paths configured.' );
        }

        const failedRows: number[] = [];
        const failedDetails: string[] = [];
        const launchTasks: Array<Promise<{ row: number; ok: boolean; error?: string }>> = [];

        for ( let i = 0; i < configs.length; i += 1 ) {
            const row = i + 1;
            const cfg = configs[i];
            const launch = mode === 'terminal' ? this.prepareTerminalBuild( cfg, row ) : this.prepareBuildLaunch( cfg, row );

            if ( launch.error || !launch.command ) {
                failedRows.push( row );
                failedDetails.push( launch.error || `Row ${row}: Failed to prepare command.` );
                continue;
            }

            launchTasks.push(
                ( mode === 'terminal'
                    ? Promise.resolve().then( () => {
                        this.createParallelBuildTerminal( this.getWorkspaceRoot(), row ).sendText( launch.command!, true );
                    } )
                    : this.runCommand( launch.command ) )
                    .then( () => ( { row, ok: true } ) )
                    .catch( ( error: any ) => ( { row, ok: false, error: error?.message || 'Failed to launch command.' } ) )
            );
        }

        const launchResults = await Promise.all( launchTasks );
        for ( const result of launchResults ) {
            if ( !result.ok ) {
                failedRows.push( result.row );
                failedDetails.push( `Row ${result.row}: ${result.error}` );
            }
        }

        const launchedCount = launchResults.filter( ( result ) => result.ok ).length;
        return { launchedCount, total: configs.length, failedRows, failedDetails };
    }

    private parseBranches( input: string ): string[] {
        return input.split( /[\n,]+/ ).map( ( v ) => v.trim() ).filter( Boolean );
    }

    private async getCurrentBranchName( workspaceRoot: string ): Promise<string> {
        const branch = ( await this.runCommand( 'git rev-parse --abbrev-ref HEAD', workspaceRoot ) ).trim();
        return branch || 'HEAD';
    }

    private async resolveBranchTarget( inputBranch: string, workspaceRoot: string ): Promise<{ displayBranch: string; diffBranch: string }> {
        if ( /^HEAD$/i.test( inputBranch ) ) {
            const currentBranch = await this.getCurrentBranchName( workspaceRoot );
            return { displayBranch: currentBranch, diffBranch: currentBranch };
        }
        return { displayBranch: inputBranch, diffBranch: inputBranch };
    }

    private buildBranchDiffReport( results: BranchDiffResult[] ): string {
        return results
            .map( ( result ) => {
                if ( result.error ) return `Branch: ${result.branch}\nError: ${result.error}`;
                return [
                    `Branch: ${result.branch}`,
                    'Changed Files (--name-status):',
                    result.nameStatus.trim() || 'No changed files.',
                    '',
                    'Diff:',
                    result.diff.trim() || 'No diff content.'
                ].join( '\n' );
            } )
            .join( '\n\n==========================================\n\n' );
    }

    private async getBranchDiffs( branchesInput: string ): Promise<string> {
        const branches = this.parseBranches( branchesInput || 'HEAD' );
        if ( branches.length === 0 ) throw new Error( 'Provide at least one branch.' );

        const workspaceRoot = this.getWorkspaceRoot();
        const results: BranchDiffResult[] = [];
        for ( const branch of branches ) {
            try {
                const resolved = await this.resolveBranchTarget( branch, workspaceRoot );
                const nameStatus = await this.runCommand( `git diff master...${resolved.diffBranch} --name-status`, workspaceRoot );
                const diff = await this.runCommand( `git diff master...${resolved.diffBranch}`, workspaceRoot );
                results.push( { branch: resolved.displayBranch, nameStatus, diff } );
            } catch ( error: any ) {
                results.push( { branch, nameStatus: '', diff: '', error: error.message || 'diff failed' } );
            }
        }

        return this.buildBranchDiffReport( results );
    }

    private async getReviewContext(): Promise<string> {
        const workspaceRoot = this.getWorkspaceRoot();
        const currentBranch = await this.getCurrentBranchName( workspaceRoot );
        const nameStatus = await this.runCommand( `git diff master...${currentBranch} --name-status`, workspaceRoot );
        const changedFilesOutput = await this.runCommand( `git diff master...${currentBranch} --name-only -z`, workspaceRoot );
        const diff = await this.runCommand( `git diff master...${currentBranch}`, workspaceRoot );
        const changedFiles = changedFilesOutput.split( '\0' ).map( ( file ) => file.trim() ).filter( Boolean );
        const fileContents: string[] = [];

        for ( const file of changedFiles ) {
            if ( path.isAbsolute( file ) || file.split( /[\\/]+/ ).includes( '..' ) ) continue;

            try {
                const content = await fs.promises.readFile( path.join( workspaceRoot, file ), 'utf8' );
                fileContents.push( `File: ${file}\n<FILE_CONTENT>\n${content}\n</FILE_CONTENT>` );
            } catch {
                // Deleted or unreadable files remain represented by the diff.
            }
        }

        return [
            `Target: master...${currentBranch}`,
            '',
            'Changed Files (--name-status):',
            nameStatus.trim() || 'No changed files.',
            '',
            'Complete Current Contents Of Changed Files:',
            fileContents.join( '\n\n' ) || 'No readable changed files.',
            '',
            'Diff:',
            diff.trim() || 'No diff content.'
        ].join( '\n' );
    }

    private async runCopilotPrompt( systemInstruction: string, prompt: string ): Promise<PromptRunResult> {
        const [model] = await vscode.lm.selectChatModels( { vendor: 'copilot' } );
        if ( !model ) {
            throw new Error( 'No VS Code chat model available. Sign in to Copilot Chat and retry.' );
        }

        const modelLabel = [
            ( model as any )?.vendor,
            ( model as any )?.family,
            ( model as any )?.id
        ].filter( Boolean ).join( '/' ) || 'copilot/unknown';

        const fullPrompt = [
            systemInstruction ? `System instructions:\n${systemInstruction}` : '',
            prompt
        ].filter( Boolean ).join( '\n\n' );

        const response = await model.sendRequest( [
            vscode.LanguageModelChatMessage.User( fullPrompt )
        ] );

        let output = '';
        for await ( const part of response.text ) output += part;
        return { text: output || 'No model response.', modelLabel };
    }

    private async generateJira( cardContext: string, branchesInput: string, cardLink: string ): Promise<{ text: string; meta: { model: string; jiraFetched: boolean } }> {
        const prompts = this.getPromptSettings();
        const fetchedCardContext = await this.fetchJiraCardContext( cardLink );
        const mergedCardContext = [fetchedCardContext, ( cardContext || '' ).trim()].filter( Boolean ).join( '\n\n---\n\n' );
        const diffReport = await this.getBranchDiffs( branchesInput || 'HEAD' );
        const userPrompt = prompts.jiraPromptTemplate
            .replace( '<INSERT_JIRA_CARD_CONTEXT>', mergedCardContext || '(No Jira context provided)' )
            .replace( '<INSERT_BRANCHES>', branchesInput || 'HEAD' )
            .replace( '<INSERT_GIT_DIFF_OUTPUT>', diffReport || '(No diff output)' );

        const result = await this.runCopilotPrompt( prompts.jiraSystemInstruction, userPrompt );
        return {
            text: `${result.text.trim()}\n\n${QUICK_CHECKLIST_BLOCK}`,
            meta: {
                model: result.modelLabel,
                jiraFetched: Boolean( fetchedCardContext.trim() )
            }
        };
    }

    private async reviewChanges(): Promise<{ text: string; meta: { model: string; target: string } }> {
        const workspaceRoot = this.getWorkspaceRoot();
        const currentBranch = await this.getCurrentBranchName( workspaceRoot );
        const prompts = this.getPromptSettings();
        const diffReport = await this.getReviewContext();
        const userPrompt = [
            prompts.reviewPromptTemplate.replace( '<INSERT_GIT_DIFF_OUTPUT>', diffReport || '(No diff output)' ),
            'Grounding rule: verify every finding against the complete current file contents. Do not claim that an import, constant, type, or helper is missing unless it is absent from the supplied full file context.'
        ].join( '\n\n' );
        const result = await this.runCopilotPrompt( prompts.reviewSystemInstruction, userPrompt );
        return {
            text: result.text,
            meta: {
                model: result.modelLabel,
                target: `master...${currentBranch}`
            }
        };
    }
}
