import type { NamedTaskMap } from '@/lib/jobs/named-tasks';

export type ExtendedSdkSnippetLanguage = 'go' | 'php' | 'java' | 'ruby' | 'dotnet';

function pickHeredocDelimiter(text: string, base: string): string {
  let delimiter = base;
  let suffix = 1;
  while (text.split('\n').some((line) => line.trim() === delimiter)) {
    delimiter = `${base}_${suffix++}`;
  }
  return delimiter;
}

function escapeSingleQuotedPhp(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll("'", String.raw`\'`);
}

function pickCSharpRawQuotes(text: string): string {
  let quotes = '"""';
  while (text.includes(quotes)) {
    quotes += '"';
  }
  return quotes;
}

function formatJavaValue(value: unknown, indent: number): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  const pad = ' '.repeat(indent);
  const childPad = ' '.repeat(indent + 4);
  if (Array.isArray(value)) {
    if (value.length === 0) return 'List.of()';
    const items = value.map((item) => `${childPad}${formatJavaValue(item, indent + 4)}`).join(',\n');
    return `List.of(\n${items}\n${pad})`;
  }
  const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined && v !== null);
  if (entries.length === 0) return 'Map.of()';
  const rendered = entries
    .map(([key, val]) => `${childPad}Map.entry(${JSON.stringify(key)}, ${formatJavaValue(val, indent + 4)})`)
    .join(',\n');
  return `Map.ofEntries(\n${rendered}\n${pad})`;
}

function buildGoSnippet(payload: { tasks: NamedTaskMap; tag?: string }, cleanOrigin: string): string {
  const tasksJson = JSON.stringify(payload.tasks, null, 2);
  const rawLiteral = tasksJson.includes('`') ? JSON.stringify(tasksJson) : `\`${tasksJson}\``;
  const tagArg = JSON.stringify(payload.tag ?? '');
  return [
    `package main`,
    ``,
    `import (`,
    `\t"context"`,
    `\t"encoding/json"`,
    `\t"fmt"`,
    `\t"log"`,
    `\t"os"`,
    ``,
    `\tfilefairy "github.com/AquilaXk/filefairy/sdk/go"`,
    `)`,
    ``,
    `func main() {`,
    `\tclient, err := filefairy.NewClient(`,
    `\t\tos.Getenv("FILEFAIRY_API_KEY"),`,
    `\t\tfilefairy.WithBaseURL(${JSON.stringify(cleanOrigin)}),`,
    `\t)`,
    `\tif err != nil {`,
    `\t\tlog.Fatal(err)`,
    `\t}`,
    `\tvar tasks map[string]any`,
    `\tif err := json.Unmarshal([]byte(${rawLiteral}), &tasks); err != nil {`,
    `\t\tlog.Fatal(err)`,
    `\t}`,
    `\tctx := context.Background()`,
    `\tjob, err := client.CreateNamedTasksJob(ctx, tasks, ${tagArg}, "", "", "")`,
    `\tif err != nil {`,
    `\t\tlog.Fatal(err)`,
    `\t}`,
    `\tfinished, err := client.WaitForJob(ctx, job.JobID, nil)`,
    `\tif err != nil {`,
    `\t\tlog.Fatal(err)`,
    `\t}`,
    `\tfmt.Println(finished)`,
    `}`,
  ].join('\n');
}

function buildPhpSnippet(payload: { tasks: NamedTaskMap; tag?: string }, cleanOrigin: string): string {
  const tasksJson = JSON.stringify(payload.tasks, null, 2);
  const delim = pickHeredocDelimiter(tasksJson, 'JSON');
  const tagOpt = payload.tag ? `, ['tag' => '${escapeSingleQuotedPhp(payload.tag)}']` : '';
  return [
    `<?php`,
    ``,
    `use FileFairy\\FileFairyClient;`,
    ``,
    `$client = new FileFairyClient(`,
    `    getenv('FILEFAIRY_API_KEY') ?: '',`,
    `    '${escapeSingleQuotedPhp(cleanOrigin)}',`,
    `);`,
    `$tasksJson = <<<'${delim}'`,
    tasksJson,
    `${delim};`,
    `$tasks = json_decode($tasksJson, true, 512, JSON_THROW_ON_ERROR);`,
    `$job = $client->createNamedTasksJob($tasks${tagOpt});`,
    `$finished = $client->waitForJob($job['jobId']);`,
    `var_dump($finished);`,
  ].join('\n');
}

function buildJavaSnippet(payload: { tasks: NamedTaskMap; tag?: string }, cleanOrigin: string): string {
  const tasksExpr = formatJavaValue(payload.tasks, 0);
  const tagArg = payload.tag ? JSON.stringify(payload.tag) : 'null';
  return [
    `import io.filefairy.sdk.FileFairyClient;`,
    `import java.util.List;`,
    `import java.util.Map;`,
    ``,
    `FileFairyClient client = FileFairyClient.builder(System.getenv("FILEFAIRY_API_KEY"))`,
    `        .baseUrl(${JSON.stringify(cleanOrigin)})`,
    `        .build();`,
    ``,
    `Map<String, Object> tasks = ${tasksExpr};`,
    `Map<String, Object> job = client.createNamedTasksJob(tasks, ${tagArg}, null, null, null);`,
    `Map<String, Object> finished = client.waitForJob((String) job.get("jobId"));`,
    `System.out.println(finished);`,
  ].join('\n');
}

function buildRubySnippet(payload: { tasks: NamedTaskMap; tag?: string }, cleanOrigin: string): string {
  const tasksJson = JSON.stringify(payload.tasks, null, 2);
  const delim = pickHeredocDelimiter(tasksJson, 'JSON');
  const tagArg = payload.tag ? `, tag: ${JSON.stringify(payload.tag)}` : '';
  return [
    `require "filefairy"`,
    `require "json"`,
    ``,
    `client = FileFairy::Client.new(`,
    `  api_key: ENV.fetch("FILEFAIRY_API_KEY"),`,
    `  base_url: ${JSON.stringify(cleanOrigin)}`,
    `)`,
    `tasks = JSON.parse(<<~'${delim}')`,
    tasksJson,
    delim,
    `job = client.create_named_tasks_job(tasks: tasks${tagArg})`,
    `finished = client.wait_for_job(job["jobId"])`,
    `puts JSON.pretty_generate(finished)`,
  ].join('\n');
}

function buildDotnetSnippet(payload: { tasks: NamedTaskMap; tag?: string }, cleanOrigin: string): string {
  const tasksJson = JSON.stringify(payload.tasks, null, 2);
  const quotes = pickCSharpRawQuotes(tasksJson);
  const tagArg = payload.tag ? `, tag: ${JSON.stringify(payload.tag)}` : '';
  return [
    `using FileFairy.Sdk;`,
    ``,
    `using var client = new FileFairyClient(`,
    `    Environment.GetEnvironmentVariable("FILEFAIRY_API_KEY") ?? string.Empty,`,
    `    ${JSON.stringify(cleanOrigin)});`,
    ``,
    `var tasksJson = ${quotes}`,
    tasksJson,
    `${quotes};`,
    ``,
    `var job = await client.CreateNamedTasksJobAsync(tasksJson${tagArg});`,
    `var finished = await client.WaitForJobAsync(job.JobId);`,
    `Console.WriteLine(finished);`,
  ].join('\n');
}

export function buildExtendedSdkSnippet(
  language: ExtendedSdkSnippetLanguage,
  payload: { tasks: NamedTaskMap; tag?: string },
  cleanOrigin: string
): string {
  switch (language) {
    case 'go':
      return buildGoSnippet(payload, cleanOrigin);
    case 'php':
      return buildPhpSnippet(payload, cleanOrigin);
    case 'java':
      return buildJavaSnippet(payload, cleanOrigin);
    case 'ruby':
      return buildRubySnippet(payload, cleanOrigin);
    case 'dotnet':
      return buildDotnetSnippet(payload, cleanOrigin);
  }
}
