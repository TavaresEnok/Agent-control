# frozen_string_literal: true
# Trusted helper only. Existing AcSafeGit and AcArtifactIdentity remain unchanged.
require 'json'
require 'digest'
require 'tmpdir'
require 'fileutils'
require_relative 'ac_safe_git'
require_relative 'ac_artifact_identity'

def git(repo, *args)
  out, _error, status = AcSafeGit.capture('-C', repo, *args)
  raise 'GIT_OPERATION_FAILED' unless status.success?
  out.strip
end

# Bounded raw object reads: never capture unbounded worker-controlled output.
def bounded_git(limit, *args)
  env = { 'PATH' => '/usr/bin:/bin', 'HOME' => '/nonexistent', 'LANG' => 'C.UTF-8' }.merge(AcSafeGit::ENVIRONMENT)
  reader, writer = IO.pipe
  pid = Process.spawn(env, 'git', *AcSafeGit::OPTIONS, *args, in: File::NULL, out: writer, err: File::NULL, unsetenv_others: true)
  writer.close
  bytes = reader.read(limit + 1) || ''.b
  if bytes.bytesize > limit
    Process.kill('KILL', pid) rescue nil
    Process.wait(pid) rescue nil
    raise 'SCAN_LIMIT'
  end
  _, status = Process.wait2(pid)
  raise 'GIT_OPERATION_FAILED' unless status.success?
  bytes
ensure
  reader&.close unless reader&.closed?
  writer&.close unless writer&.closed?
end

begin
  input = JSON.parse(STDIN.read(65_537))
  raise 'INVALID_REQUEST' unless input.is_a?(Hash)
  expected = case input['action']
    when 'head' then %w[action repo targetRef]
    when 'identity-at' then %w[action base candidate repo sourceRepo]
    when 'verify-composition' then %w[action base candidate repo sourceRepo sources]
    when 'import' then %w[action base candidate repo sourceRepo]
    when 'compose' then %w[action base destination repo sources]
    when 'identity', 'diff', 'qa-evidence' then %w[action base candidate repo]
    when 'protected-paths' then %w[action base candidate paths repo]
    when 'scan-new-secrets' then %w[action base candidate repo secrets]
    when 'observe' then %w[action base candidate repo targetRef]
    when 'snapshot' then %w[action base candidate destination repo]
    when 'cas' then %w[action base candidate operationId repo targetRef]
    when 'rebase' then %w[action base candidate repo targetRef writePaths]
    else raise 'INVALID_ACTION'
  end
  raise 'INVALID_REQUEST' unless input.keys.sort == expected.sort
  raise 'INVALID_ACTION' unless %w[head identity diff qa-evidence protected-paths scan-new-secrets observe snapshot cas rebase compose import verify-composition identity-at].include?(input['action'])
  if input['action'] == 'head'
    ref = input.fetch('targetRef')
    raise 'INVALID_REQUEST' unless ref.is_a?(String) && ref.match?(/\Arefs\/heads\/[A-Za-z0-9][A-Za-z0-9\/_-]*\z/)
    repo = File.realpath(input.fetch('repo')); commit = git(repo, 'rev-parse', '--verify', ref)
    raise 'INVALID_GIT_ID' unless commit.match?(/\A[0-9a-f]{40}\z/)
    puts JSON.generate({commit: commit, targetRef: ref}); exit 0
  end
  (input['action'] == 'compose' ? %w[base] : %w[base candidate]).each do |key|
    raise 'INVALID_GIT_ID' unless input[key].is_a?(String) && input[key].match?(/\A(?:[0-9a-f]{40}|[0-9a-f]{64})\z/)
  end
  repo = File.realpath(input.fetch('repo'))
  base = input.fetch('base')
  if input['action'] == 'compose'
    destination = input.fetch('destination'); sources = input.fetch('sources')
    raise 'INVALID_REQUEST' unless destination.is_a?(String) && destination.start_with?('/') && !File.exist?(destination) && !File.symlink?(destination) && sources.is_a?(Array) && sources.length.between?(1, 16)
    seen = []
    sources.each do |source|
      raise 'INVALID_REQUEST' unless source.is_a?(Hash) && [ %w[base commit tree writePaths].sort, %w[base commit tree writePaths sourceRepo].sort ].include?(source.keys.sort) && source['base'] == base &&
        %w[commit tree].all? { |k| source[k].is_a?(String) && source[k].match?(/\A(?:[0-9a-f]{40}|[0-9a-f]{64})\z/) } &&
        source['writePaths'].is_a?(Array) && source['writePaths'].all? { |p| p.is_a?(String) && p.match?(%r{\A[^/\x00-\x1f]+(?:/[^/\x00-\x1f]+)*\z}) && p.split('/').none? { |part| %w[. .. .git].include?(part.downcase) } }
      if source['sourceRepo']
        AcSafeGit.with_repository(File.realpath(source['sourceRepo'])) do |metadata|
          _, _, fetched = AcSafeGit.capture('-C', repo, 'fetch', '--no-tags', metadata, source['commit'])
          raise 'GIT_OPERATION_FAILED' unless fetched.success?
        end
      end
      raise 'INVALID_REQUEST' unless git(repo, 'rev-parse', "#{source['commit']}^{tree}") == source['tree'] && git(repo, 'rev-parse', "#{source['commit']}^") == base
      paths, _, status = AcSafeGit.capture('-C', repo, 'diff-tree', '--no-commit-id', '--name-only', '--no-renames', '-r', '-z', base, source['commit'])
      raise 'GIT_OPERATION_FAILED' unless status.success?
      entries, _, status = AcSafeGit.capture('-C', repo, 'ls-tree', '-r', '-z', source['commit'])
      raise 'GIT_OPERATION_FAILED' unless status.success?
      modes = entries.split("\0").to_h do |entry|
        header, path = entry.split("\t", 2)
        [path, header.split(' ', 2).first]
      end
      paths.split("\0").each do |path|
        raise 'INVALID_REQUEST' unless source['writePaths'].any? { |scope| path == scope || path.start_with?(scope + '/') }
        raise 'INVALID_REQUEST' if modes[path] && !%w[100644 100755].include?(modes[path])
        raise 'INVALID_REQUEST' if seen.any? { |prior| path == prior || path.start_with?(prior + '/') || prior.start_with?(path + '/') }
        seen << path
      end
    end
    AcSafeGit.with_repository(repo) do |metadata|
      _, _, cloned = AcSafeGit.capture('clone', '--no-local', '--no-checkout', '--', metadata, destination)
      raise 'GIT_OPERATION_FAILED' unless cloned.success?
      ([base] + sources.map { |source| source['commit'] }).each do |object|
        _, _, fetched = AcSafeGit.capture('-C', destination, 'fetch', '--no-tags', metadata, object)
        raise 'GIT_OPERATION_FAILED' unless fetched.success?
      end
    end
    sources.each_with_index do |source, index|
      git(destination, 'update-ref', "refs/agent-control/sources/#{index}", source['commit'])
    end
    git(destination, 'checkout', '--detach', base)
    current = git(destination, 'rev-parse', "#{base}^{tree}")
    sources.each do |source|
      git(destination, 'read-tree', '-m', base, current, source['commit'])
      raise 'INVALID_REQUEST' unless git(destination, 'ls-files', '-u').empty?
      current = git(destination, 'write-tree')
    end
    candidate = git(destination, 'commit-tree', current, '-p', base, '-m', 'Agent Control deterministic composition')
    git(destination, 'checkout', '--detach', candidate)
    tree = git(destination, 'rev-parse', "#{candidate}^{tree}")
    AcSafeGit.with_repository(destination) do |metadata|
      _, _, fetched = AcSafeGit.capture('-C', repo, 'fetch', '--no-tags', metadata, candidate)
      raise 'GIT_OPERATION_FAILED' unless fetched.success?
    end
    raise 'GIT_OPERATION_FAILED' unless git(repo, 'rev-parse', "#{candidate}^{tree}") == tree
    puts JSON.generate({commit: candidate, base: base, tree: tree, legacyDigest: AcArtifactIdentity.digest(repo: destination, commit: candidate, base: base), source: 'AcSafeGit+AcArtifactIdentity', snapshot: File.realpath(destination)})
    exit 0
  end
  candidate = input.fetch('candidate')
  if input['action'] == 'identity-at'
    source_repo = File.realpath(input.fetch('sourceRepo'))
    raise 'GIT_OPERATION_FAILED' unless git(source_repo, 'rev-parse', 'HEAD') == candidate && git(source_repo, 'rev-parse', "#{candidate}^") == base
    tree = git(source_repo, 'rev-parse', "#{candidate}^{tree}")
    puts JSON.generate({commit: candidate, base: base, tree: tree, legacyDigest: AcArtifactIdentity.digest(repo: source_repo, commit: candidate, base: base), source: 'AcSafeGit+AcArtifactIdentity'})
    exit 0
  end
  if input['action'] == 'verify-composition'
    source_repo = File.realpath(input.fetch('sourceRepo')); sources = input.fetch('sources')
    raise 'INVALID_REQUEST' unless sources.is_a?(Array) && sources.length.between?(1, 16) && sources.all? { |id| id.is_a?(String) && id.match?(/\A(?:[0-9a-f]{40}|[0-9a-f]{64})\z/) }
    raise 'GIT_OPERATION_FAILED' unless git(source_repo, 'rev-parse', 'HEAD') == candidate && git(source_repo, 'rev-parse', "#{candidate}^") == base
    sources.each_with_index { |id, index| raise 'GIT_OPERATION_FAILED' unless git(source_repo, 'rev-parse', "refs/agent-control/sources/#{index}") == id }
    tree = git(source_repo, 'rev-parse', "#{candidate}^{tree}")
    puts JSON.generate({commit: candidate, base: base, tree: tree, legacyDigest: AcArtifactIdentity.digest(repo: source_repo, commit: candidate, base: base), source: 'AcSafeGit+AcArtifactIdentity'})
    exit 0
  end
  if input['action'] == 'import'
    source_repo = File.realpath(input.fetch('sourceRepo'))
    AcSafeGit.with_repository(source_repo) do |metadata|
      _, _, fetched = AcSafeGit.capture('-C', repo, 'fetch', '--no-tags', metadata, candidate)
      raise 'GIT_OPERATION_FAILED' unless fetched.success?
    end
  end
  git(repo, 'cat-file', '-e', "#{base}^{commit}")
  git(repo, 'cat-file', '-e', "#{candidate}^{commit}")
  tree = git(repo, 'rev-parse', '--verify', "#{candidate}^{tree}")
  identity = {commit: candidate, base: base, tree: tree,
    legacyDigest: AcArtifactIdentity.digest(repo: repo, commit: candidate, base: base),
    source: 'AcSafeGit+AcArtifactIdentity'}
  if %w[identity import].include?(input['action'])
    puts JSON.generate(identity)
  elsif input['action'] == 'observe'
    ref = input.fetch('targetRef')
    raise 'INVALID_REQUEST' unless ref.is_a?(String) && ref.match?(/\Arefs\/heads\/[A-Za-z0-9][A-Za-z0-9\/_-]*\z/)
    puts JSON.generate(identity.merge({targetRef: ref, head: git(repo, 'rev-parse', '--verify', ref)}))
  elsif input['action'] == 'scan-new-secrets'
    secrets = input.fetch('secrets')
    raise 'INVALID_REQUEST' unless secrets.is_a?(Array) && secrets.length <= 256 && secrets.all? { |value| value.is_a?(String) && !value.empty? } && secrets.sum(&:bytesize) <= 48_000
    # Only objects newly reachable from candidate are examined: inherited base
    # objects are not reclassified. No working tree, filters, hooks or refs are
    # trusted. Every expanded object is bounded before reading its content.
    found = false
    AcSafeGit.with_repository(repo) do |metadata|
      objects = bounded_git(128 * 1024, '--git-dir', metadata, 'rev-list', '--objects', '--no-object-names', candidate, "^#{base}")
      ids = objects.lines.map(&:strip).reject(&:empty?).uniq
      # A new path may reuse a blob already reachable from base. Enumerate
      # each newly reachable commit's tree against the base tree as well.
      read_tree = lambda do |commit|
        data = bounded_git(8 * 1024 * 1024, '--git-dir', metadata, 'ls-tree', '-r', '-z', '--full-tree', commit)
        data.b.split("\0").to_h do |entry|
          header, path = entry.split("\t", 2); mode, kind, object = header.split(' ', 3)
          raise 'GIT_OPERATION_FAILED' unless path && %w[blob commit].include?(kind) && object&.match?(/\A(?:[a-f0-9]{40}|[a-f0-9]{64})\z/)
          [path, [mode, kind, object]]
        end
      end
      baseline = read_tree.call(base)
      commits = bounded_git(32 * 1024, '--git-dir', metadata, 'rev-list', candidate, "^#{base}")
      commit_ids = commits.lines.map(&:strip).reject(&:empty?)
      raise 'SCAN_LIMIT' if commit_ids.length > 256
      commit_ids.each do |commit_id|
        read_tree.call(commit_id).each do |path, entry|
          ids << entry[2] if entry[1] == 'blob' && baseline[path] != entry
        end
      end
      ids.uniq!
      raise 'SCAN_LIMIT' if ids.length > 1024 || ids.any? { |id| !id.match?(/\A(?:[a-f0-9]{40}|[a-f0-9]{64})\z/) }
      total = 0
      ids.each do |id|
        size = bounded_git(64, '--git-dir', metadata, 'cat-file', '-s', id)
        raise 'GIT_OPERATION_FAILED' unless size.match?(/\A[0-9]+\s*\z/)
        length = size.to_i; total += length
        raise 'SCAN_LIMIT' if length > 4 * 1024 * 1024 || total > 32 * 1024 * 1024
        kind = bounded_git(32, '--git-dir', metadata, 'cat-file', '-t', id).strip
        raise 'GIT_OPERATION_FAILED' unless %w[blob tree commit tag].include?(kind)
        bytes = bounded_git(length, '--git-dir', metadata, 'cat-file', kind, id)
        raise 'GIT_OPERATION_FAILED' unless bytes.bytesize == length
        found ||= secrets.any? { |secret| bytes.b.include?(secret.b) }
      end
    end
    puts JSON.generate(identity.merge({secretFound: found}))
  elsif input['action'] == 'protected-paths'
    paths = input.fetch('paths')
    raise 'INVALID_REQUEST' unless paths.is_a?(Array) && paths.length.between?(1, 64) && paths.all? do |path|
      path.is_a?(String) && path.bytesize.between?(1, 240) && path.match?(%r{\A[A-Za-z0-9._@+\-]+(?:/[A-Za-z0-9._@+\-]+)*/?\z}) && path.split('/').none? { |part| %w[. ..].include?(part) }
    end
    # AcSafeGit sets GIT_LITERAL_PATHSPECS=1; magic prefixes would be treated as filenames.
    specs = paths.map { |path| path.delete_suffix('/') }
    _, _, status = AcSafeGit.capture('-C', repo, 'diff', '--quiet', '--no-ext-diff', '--no-textconv', '--no-renames', base, candidate, '--', *specs)
    raise 'GIT_OPERATION_FAILED' unless [0, 1].include?(status.exitstatus)
    puts JSON.generate(identity.merge({protectedChanged: status.exitstatus == 1}))
  elsif input['action'] == 'qa-evidence'
    # Facts the QA verdict must not ignore: test files this change deletes, and focus markers that make a runner skip the rest.
    test_path = %r{(?:\A|/)(?:tests?|__tests__|specs?)/|\.(?:test|spec)\.[cm]?[jt]sx?\z|_test\.(?:py|go)\z|(?:\A|/)test_[^/]*\.py\z}
    # Renames are detected (-M), so moving a test is not deleting it. Only test files this change adds or edits are searched
    # for focus markers: an old marker elsewhere is not this change's doing.
    names, _, name_status = AcSafeGit.capture('-C', repo, 'diff', '--name-status', '-M', '-z', base, candidate, '--')
    raise 'GIT_OPERATION_FAILED' unless name_status.success?
    deleted = []
    touched = {}
    fields = names.split("\0")
    until fields.empty?
      code = fields.shift.to_s
      paths = code.start_with?('R', 'C') ? [fields.shift, fields.shift] : [fields.shift]
      path = paths.last
      next if path.nil?
      if code == 'D'
        deleted << path.dup.force_encoding('UTF-8').scrub if path.match?(test_path) && deleted.length < 50
      elsif path.match?(test_path)
        touched[path] = true
      end
    end
    focus = '(^|[^A-Za-z0-9_$.])((describe|it|test|context|suite)\.only|fit|fdescribe)[[:space:]]*\('
    out, _, grep_status = AcSafeGit.capture('-C', repo, 'grep', '-I', '-n', '-z', '-E', '-e', focus, candidate)
    raise 'GIT_OPERATION_FAILED' unless [0, 1].include?(grep_status.exitstatus)
    focused = []
    out.each_line("\n") do |line|
      # `git grep -z <tree>` prints `<tree>:<path>\0<line>\0<text>`.
      named, number = line.split("\0", 3)
      path = named&.delete_prefix("#{candidate}:")
      next unless path && number && path != named && touched[path]
      focused << { path: path.dup.force_encoding('UTF-8').scrub, line: number.to_i }
      break if focused.length >= 50
    end
    puts JSON.generate(identity.merge({deletedTests: deleted, focused: focused}))
  elsif input['action'] == 'diff'
    diff = git(repo, 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', base, candidate, '--')
    # The changed-file list travels whole whenever it fits, so a judge of a cut diff knows what it did not see.
    names, _, name_status = AcSafeGit.capture('-C', repo, 'diff', '--name-status', '--no-renames', '-z', base, candidate, '--')
    raise 'GIT_OPERATION_FAILED' unless name_status.success?
    fields = names.split("\0")
    files = []
    budget = 12_000
    total = 0
    fields.each_slice(2) do |status_code, path|
      next if path.nil? || path.empty?
      total += 1
      entry = { status: status_code.to_s[0, 2], path: path.dup.force_encoding('UTF-8').scrub }
      cost = entry[:path].bytesize + 16
      next if budget < cost
      budget -= cost
      files << entry
    end
    puts JSON.generate(identity.merge({diff: diff.byteslice(0, 20_000).force_encoding('UTF-8').scrub,
      truncated: diff.bytesize > 20_000, diffBytes: diff.bytesize, diffSha256: Digest::SHA256.hexdigest(diff),
      files: files, filesTotal: total}))
  elsif input['action'] == 'snapshot'
    destination = input.fetch('destination')
    raise 'INVALID_REQUEST' unless destination.is_a?(String) && destination.start_with?('/') && !File.exist?(destination) && !File.symlink?(destination)
    AcSafeGit.with_repository(repo) do |metadata|
      _out, _error, cloned = AcSafeGit.capture('clone', '--no-local', '--no-checkout', '--', metadata, destination)
      raise 'GIT_OPERATION_FAILED' unless cloned.success?
      # Imported native artifacts may be reachable only by their immutable ID,
      # not by a branch. Transfer that exact object before checkout.
      _out, _error, fetched = AcSafeGit.capture('-C', destination, 'fetch', '--no-tags', metadata, candidate)
      raise 'GIT_OPERATION_FAILED' unless fetched.success?
    end
    git(destination, 'checkout', '--detach', candidate)
    raise 'GIT_OPERATION_FAILED' unless AcArtifactIdentity.digest(repo: destination, commit: candidate, base: base) == identity[:legacyDigest]
    puts JSON.generate(identity.merge({snapshot: File.realpath(destination)}))
  elsif input['action'] == 'rebase'
    ref = input.fetch('targetRef')
    write_paths = input.fetch('writePaths')
    raise 'INVALID_REQUEST' unless ref.is_a?(String) && ref.match?(/\Arefs\/heads\/[A-Za-z0-9][A-Za-z0-9\/_-]*\z/) &&
      write_paths.is_a?(Array) && write_paths.length <= 64 &&
      write_paths.all? { |p| p.is_a?(String) && p.match?(%r{\A[^/\x00-\x1f]+(?:/[^/\x00-\x1f]+)*\z}) && p.split('/').none? { |part| %w[. .. .git].include?(part.downcase) } }
    new_base = git(repo, 'rev-parse', '--verify', ref)
    raise 'INVALID_GIT_ID' unless new_base.match?(/\A[0-9a-f]{40}\z/)
    _out, _error, ancestor = AcSafeGit.capture('-C', repo, 'merge-base', '--is-ancestor', base, candidate)
    raise 'GIT_OPERATION_FAILED' unless ancestor.success?
    if new_base == base
      puts JSON.generate(identity.merge({status: 'unchanged'}))
      exit 0
    end
    Dir.mktmpdir('ac-git-rebase-') do |tmp|
      work = File.join(tmp, 'work')
      AcSafeGit.with_repository(repo) do |metadata|
        _out, _error, cloned = AcSafeGit.capture('clone', '--no-local', '--no-checkout', '--', metadata, work)
        raise 'GIT_OPERATION_FAILED' unless cloned.success?
        [base, candidate, new_base].uniq.each do |object|
          _out, _error, fetched = AcSafeGit.capture('-C', work, 'fetch', '--no-tags', metadata, object)
          raise 'GIT_OPERATION_FAILED' unless fetched.success?
        end
      end
      if candidate == base
        puts JSON.generate({status: 'empty', base: new_base})
        exit 0
      end
      mt_out, _mt_err, mt_status = AcSafeGit.capture('-C', work, 'merge-tree', '--write-tree', '--no-messages', "--merge-base=#{base}", new_base, candidate)
      if mt_status.exitstatus == 1
        puts JSON.generate({status: 'conflict', base: new_base})
        exit 0
      end
      raise 'GIT_OPERATION_FAILED' unless mt_status.success?
      rebased_tree = mt_out.lines.first.to_s.strip
      raise 'GIT_OPERATION_FAILED' unless rebased_tree.match?(/\A(?:[0-9a-f]{40}|[0-9a-f]{64})\z/)
      if rebased_tree == git(work, 'rev-parse', "#{new_base}^{tree}")
        puts JSON.generate({status: 'empty', base: new_base})
        exit 0
      end
      rebased_commit = git(work, 'commit-tree', rebased_tree, '-p', new_base, '-m', "Agent Control rebase #{candidate} onto #{new_base}")
      paths, _, diff_status = AcSafeGit.capture('-C', work, 'diff-tree', '--no-commit-id', '--name-only', '--no-renames', '-r', '-z', new_base, rebased_commit)
      raise 'GIT_OPERATION_FAILED' unless diff_status.success?
      entries, _, ls_status = AcSafeGit.capture('-C', work, 'ls-tree', '-r', '-z', rebased_commit)
      raise 'GIT_OPERATION_FAILED' unless ls_status.success?
      modes = entries.split("\0").to_h do |entry|
        header, path = entry.split("\t", 2)
        [path, header.split(' ', 2).first]
      end
      paths.split("\0").each do |path|
        next if path.empty?
        raise 'INVALID_REQUEST' if !write_paths.empty? && !write_paths.any? { |scope| path == scope || path.start_with?(scope + '/') }
        raise 'INVALID_REQUEST' if modes[path] && !%w[100644 100755].include?(modes[path])
      end
      AcSafeGit.with_repository(work) do |metadata|
        _out, _error, fetched = AcSafeGit.capture('-C', repo, 'fetch', '--no-tags', metadata, rebased_commit)
        raise 'GIT_OPERATION_FAILED' unless fetched.success?
      end
      raise 'GIT_OPERATION_FAILED' unless git(repo, 'rev-parse', "#{rebased_commit}^{tree}") == rebased_tree
      puts JSON.generate({
        status: 'rebased',
        commit: rebased_commit,
        base: new_base,
        tree: rebased_tree,
        legacyDigest: AcArtifactIdentity.digest(repo: repo, commit: rebased_commit, base: new_base),
        source: 'AcSafeGit+AcArtifactIdentity',
      })
    end
  else
    ref = input.fetch('targetRef'); operation = input.fetch('operationId')
    raise 'INVALID_REQUEST' unless ref.is_a?(String) && ref.match?(/\Arefs\/heads\/[A-Za-z0-9][A-Za-z0-9\/_-]*\z/) &&
      operation.is_a?(String) && operation.match?(/\A[0-9a-f-]{36}\z/)
    if git(repo, 'rev-parse', '--verify', ref) != base
      puts JSON.generate({status: 'rejected', reason: 'BASE_MOVED'})
    else
      _out, _error, ancestor = AcSafeGit.capture('-C', repo, 'merge-base', '--is-ancestor', base, candidate)
      raise 'GIT_OPERATION_FAILED' unless ancestor.success?
      git(repo, 'update-ref', '-m', "agent-control:#{operation}", ref, candidate, base)
      puts JSON.generate(identity.merge({status: 'integrated', operationId: operation, targetRef: ref}))
    end
  end
rescue StandardError => error
  # Never return repository/configuration data, raw Git stderr or credentials.
  allowed = %w[INVALID_REQUEST INVALID_ACTION INVALID_GIT_ID GIT_OPERATION_FAILED]
  puts JSON.generate({error: allowed.include?(error.message) ? error.message : 'UNSAFE_OR_UNAVAILABLE_REPOSITORY'})
  exit 1
end
