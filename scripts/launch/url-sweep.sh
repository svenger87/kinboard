#!/usr/bin/env bash
# Launch-day URL and address sweep: Kinboard -> Tiedenwerk.
#
# Rewrites, in every tracked text file:
#   email   anything@kinboard.app            -> anything@tiedenwerk.com
#   domain  kinboard.app, demo.kinboard.app  -> tiedenwerk.com, demo.tiedenwerk.com
#           (tiedenwerk.com is the primary domain; .app and .org only redirect to it)
#   repo    svenger87/kinboard[...]          -> svenger87/tiedenwerk[...]
#           (github.com repo/wiki/issues/discussions/releases/blob/raw links,
#           shields.io badges, `--repo` flags, API repo constants, the wiki git
#           remote, and the regex-escaped form `svenger87\/kinboard` in specs;
#           svenger87/kinboard-homeassistant becomes svenger87/tiedenwerk-homeassistant)
#   ghcr    ghcr.io/svenger87/kinboard       -> ghcr.io/svenger87/tiedenwerk
#   funding .github/FUNDING.yml: the custom sponsor link goes live as tiedenwerk.com/sponsor
#   title   RELEASE.md `--title "Kinboard vX.Y.Z"`
#
# --check also fails on any tiedenwerk.app / tiedenwerk.org (category wrongtld): those
# names only redirect, so nothing may link to them. The sweep never writes them.
#
# except where scripts/launch/url-sweep.allow says the old name stays on purpose.
# Only the matched token changes; the path, query and fragment after it are kept.
#
# Usage (from anywhere inside the repo):
#   scripts/launch/url-sweep.sh            apply the sweep (idempotent; a second run changes nothing)
#   scripts/launch/url-sweep.sh --dry-run  show what would change, per file and category
#   scripts/launch/url-sweep.sh --check    list every old reference not on the allow-list; exit 1 if any
#   scripts/launch/url-sweep.sh --kept     list every allow-listed reference with its reason
#   scripts/launch/url-sweep.sh --verify <base-ref>
#                                          compare the working tree with <base-ref>: every rewritten
#                                          URL must be the old URL with only the name swapped, no URL
#                                          may appear or vanish, and every github.com/svenger87/tiedenwerk
#                                          blob/tree/wiki link must name a path that exists.
set -euo pipefail

mode="apply"
base=""
case "${1:-}" in
  "") ;;
  --dry-run) mode="dry-run" ;;
  --check) mode="check" ;;
  --kept) mode="kept" ;;
  --verify) mode="verify"; base="${2:?--verify needs a base ref, e.g. private/rebrand/tiedenwerk}" ;;
  -h|--help) sed -n '2,31p' "$0"; exit 0 ;;
  *) echo "unknown option: $1 (try --help)" >&2; exit 2 ;;
esac

# The base ref reaches git only as an argument, never through a shell. It must
# still look like a plain ref name: an option (--output=x) or anything carrying
# shell syntax (a;b, $(...), backticks, quotes, spaces) is refused here.
if [[ "$mode" == "verify" ]] && { [[ ! "$base" =~ ^[A-Za-z0-9._/-]+$ ]] || [[ "$base" == -* ]]; }; then
  echo "refusing base ref '$base': use a branch, tag or commit name (letters, digits, . _ / -, not starting with -)" >&2
  exit 2
fi

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(git -C "$here" rev-parse --show-toplevel)"
allow="$here/url-sweep.allow"
cd "$root"

[[ -f "$allow" ]] || { echo "missing allow-list: $allow" >&2; exit 2; }

# Candidate files: tracked, text, containing any old token. The script and its
# allow-list describe the old names, so they are never swept.
candidates() {
  git grep -z -I -l -E 'kinboard\.app|svenger87\\?/kinboard|kinboard\.dev|--title "Kinboard|tiedenwerk\.(app|org)' -- . \
    ':(exclude)scripts/launch/url-sweep.sh' ':(exclude)scripts/launch/url-sweep.allow' || true
}

if [[ "$mode" == "verify" ]]; then
  git rev-parse --verify -q --end-of-options "$base^{commit}" >/dev/null || { echo "unknown ref: $base" >&2; exit 2; }
  ALLOW="$allow" exec perl -e '
    use strict; use warnings;
    my ($base) = @ARGV;
    die "refusing base ref\n" unless $base =~ m{^[A-Za-z0-9._/-]+$} && $base !~ /^-/;
    # Every git call takes its arguments as a list: no shell sees the base ref
    # or a file name, whatever characters they contain. Returns (output, status).
    sub git_out {
      my ($quiet, @args) = @_;
      my $saved;
      if ($quiet) { open $saved, ">&", \*STDERR or die "dup: $!"; open STDERR, ">", "/dev/null" or die "/dev/null: $!" }
      my $pid = open my $p, "-|", "git", @args;
      if ($quiet) { open STDERR, ">&", $saved or die "restore: $!" }
      defined $pid or die "git $args[0]: $!";
      local $/; my $out = <$p>; close $p;
      return ($out // "", $?);
    }
    my ($diff, $drc) = git_out(0, "diff", "-z", "--name-only", $base, "--", ".", ":(exclude)scripts/launch");
    die "git diff failed\n" if $drc;
    my @files = split /\0/, $diff;
    my $url = qr{(?:https?://|git\@github\.com:)[^\s<>"`)\]\x27]+};
    my $bad = 0; my $checked = 0; my $links = 0;
    for my $f (@files) {
      next unless -f $f;
      my ($old, $src) = git_out(1, "show", "$base:$f"); next if $src != 0;
      open my $fh, "<", $f or die "$f: $!"; local $/; my $new = <$fh>; close $fh;
      my @o = ($old =~ /$url/g); my @n = ($new =~ /$url/g);
      if (@o != @n) { print "COUNT  $f: $base has ".scalar(@o)." URLs, working tree ".scalar(@n)."\n"; $bad++; next; }
      for my $i (0..$#o) {
        next if $o[$i] eq $n[$i];
        $checked++;
        (my $back = $n[$i]) =~ s{svenger87/tiedenwerk}{svenger87/kinboard}g;
        $back =~ s{tiedenwerk\.com}{kinboard.app}g;
        $back =~ s{kinboard\.app/sponsor}{kinboard.dev/sponsor} if $f eq ".github/FUNDING.yml";
        if ($back ne $o[$i]) { print "SUFFIX $f: $o[$i] -> $n[$i]\n"; $bad++; }
      }
    }
    # Every link into this repo that names a path must name one that exists.
    # The repo is named by a "# self-repo: <name>" line in the allow-list.
    my ($allow) = ($ENV{ALLOW});
    my $self = "tiedenwerk";
    open my $al, "<", $allow or die "$allow: $!";
    while (<$al>) { $self = $1 if /^#\s*self-repo:\s*(\S+)/ } close $al;
    my ($listed) = git_out(0, "ls-files", "-z", "--", "docs/wiki/*.md");
    my %wiki = map { s{^docs/wiki/}{}; s{\.md$}{}; ($_ => 1) } split /\0/, $listed;
    my $end = "[^] )\"\x27\x60<>#?]+";   # < too: XML templates close the tag right after the URL
    my $pat = "github\\.com/svenger87/$self/(blob|tree)/main/$end|raw\\.githubusercontent\\.com/svenger87/$self/main/$end|github\\.com/svenger87/$self/wiki/[A-Za-z0-9_.-]+";
    open my $g, "-|", "git", "grep", "-z", "-n", "-I", "-o", "-E", $pat, "--", ".", ":(exclude)scripts/launch", ":(exclude)CHANGELOG.md" or die "git grep: $!";
    while (my $line = <$g>) {
      chomp $line;
      my ($f, $n, $u) = split /\0/, $line, 3;
      $links++;
      if ($u =~ m{/(?:blob/|tree/)?main/(.+)$}) {
        (my $p = $1) =~ s{[.,;:]+$}{};
        next if -e $p;
        print "PATH   $f:$n: $u (no such path on this branch)\n"; $bad++;
      } elsif ($u =~ m{/wiki/(.+)$}) {
        my $p = $1; $p =~ s{[.,;:]+$}{};
        next if $p eq "_new" || $wiki{$p};
        print "WIKI   $f:$n: $u (no docs/wiki/$p.md)\n"; $bad++;
      }
    }
    print "verify: $checked rewritten URLs keep their suffix; $links blob/tree/wiki links checked; $bad problem(s)\n";
    exit($bad ? 1 : 0);
  ' "$base"
fi

# One perl run over all candidates (the list is small); xargs would report 123 for any failure.
mapfile -d '' -t files < <(candidates)
(( ${#files[@]} )) || { [[ "$mode" == "check" ]] && echo "check: OK (no old references at all)"; exit 0; }
MODE="$mode" ALLOW="$allow" perl -e '
use strict; use warnings;
my $mode = $ENV{MODE};

# --- allow-list: path-glob <TAB> categories <TAB> line-regex <TAB> reason
my @allow;
open my $a, "<", $ENV{ALLOW} or die "$ENV{ALLOW}: $!";
while (<$a>) {
  chomp; next if /^\s*(#|$)/;
  my ($glob, $cats, $re, $reason) = split /\t+/, $_, 4;
  die "allow-list line $.: needs 4 tab-separated fields\n" unless defined $reason;
  (my $g = quotemeta $glob) =~ s/\\\*\\\*/.*/g; $g =~ s/\\\*/[^\/]*/g;
  push @allow, { glob => qr/^$g$/, cats => { map { $_ => 1 } split /,/, $cats },
                 re => ($re eq "\@history" ? undef : qr/$re/), history => ($re eq "\@history"), reason => $reason };
}
close $a;

# --- rules, applied in this order to each line
my @rules = (
  [ email  => qr/(?<=[A-Za-z0-9._%+-])\@kinboard\.app(?![A-Za-z0-9-])/,  sub { "\@tiedenwerk.com" } ],
  [ domain => qr/(?<![A-Za-z0-9_\@-])kinboard\.app(?![A-Za-z0-9-])/,     sub { "tiedenwerk.com" } ],
  [ ghcr   => qr/ghcr\.io\/svenger87\/kinboard(?![A-Za-z0-9_-])/,         sub { "ghcr.io/svenger87/tiedenwerk" } ],
  [ repo   => qr/(?<!ghcr\.io\/)svenger87(\\?\/)kinboard(?![A-Za-z0-9_])/, sub { "svenger87$1tiedenwerk" } ],
  [ funding=> qr/^#[ \t]*custom: \["https:\/\/kinboard\.dev\/sponsor"\]|(?<=open_collective: )kinboard\b/, sub { $_[0] eq "kinboard" ? "tiedenwerk" : q{custom: ["https://tiedenwerk.com/sponsor"]} }, qr{^\.github/FUNDING\.yml$} ],
  [ title  => qr/(?<=--title ")Kinboard(?= v)/,                            sub { "Tiedenwerk" }, qr{^RELEASE\.md$} ],
  # Never rewritten, only reported: the redirect-only domains must not be linked.
  [ wrongtld => qr/tiedenwerk\.(?:app|org)(?![A-Za-z0-9-])/, undef, undef, "report-only" ],
);

my (%changed, %kept, %left, @report);
for my $file (@ARGV) {
  open my $fh, "<", $file or die "$file: $!";
  my @lines = <$fh>; close $fh;
  # CHANGELOG history zone: from the first released heading to the end, except the [Unreleased] link.
  my $hist_from = 1e9;
  for my $i (0..$#lines) { if ($lines[$i] =~ /^## \[\d/) { $hist_from = $i; last } }
  my $dirty = 0;
  for my $i (0..$#lines) {
    my $line = $lines[$i];
    for my $r (@rules) {
      my ($cat, $re, $to, $only, $report_only) = @$r;
      next if $only && $file !~ $only;
      next unless $line =~ $re;
      my $why;
      for my $e (@allow) {
        next unless $file =~ $e->{glob} && ($e->{cats}{$cat} || $e->{cats}{"*"});
        if ($e->{history}) { next unless $i >= $hist_from && $line !~ /^\[Unreleased\]:/ }
        else { next unless $line =~ $e->{re} }
        $why = $e->{reason}; last;
      }
      my $n = () = $line =~ /$re/g;
      my $loc = sprintf "%s:%d", $file, $i + 1;
      if (defined $why) {
        $kept{$cat} += $n;
        push @report, "KEEP   [$cat] $loc  ($why)" if $mode eq "kept";
        next;
      }
      if ($mode eq "check" || ($report_only && $mode ne "kept")) {
        $left{$cat} += $n;
        (my $show = $line) =~ s/^\s+|\s+$//g; $show = substr($show, 0, 160);
        push @report, ($report_only ? "WRONG " : "OLD   ") . " [$cat] $loc: $show";
        next;
      }
      $line =~ s/$re/$to->($&)/ge;
      $changed{$cat} += $n; $dirty = 1;
      push @report, "CHANGE [$cat] $loc  (x$n)" if $mode eq "dry-run";
    }
    $lines[$i] = $line;
  }
  if ($dirty && $mode eq "apply") {
    open my $out, ">", $file or die "$file: $!"; print $out @lines; close $out;
  }
}
print "$_\n" for @report;
my @cats = qw(email domain repo ghcr funding title wrongtld);
my $fmt = sub { my $h = shift; join ", ", map { "$_ " . ($h->{$_} // 0) } @cats };
if ($mode eq "check") {
  my $total = 0; $total += $_ for values %left;
  print "check: old references left: ", $fmt->(\%left), "\n";
  print "check: allow-listed (kept): ", $fmt->(\%kept), "\n";
  print $total ? "check: FAIL, $total old reference(s) outside the allow-list\n" : "check: OK\n";
  exit($total ? 1 : 0);
}
print(($mode eq "apply" ? "changed: " : $mode eq "dry-run" ? "would change: " : "kept: "),
      $fmt->($mode eq "kept" ? \%kept : \%changed), "\n");
print "kept (allow-listed): ", $fmt->(\%kept), "\n" unless $mode eq "kept";
if ($left{wrongtld}) { print "FAIL: $left{wrongtld} link(s) to tiedenwerk.app/.org; use tiedenwerk.com\n"; exit 1 }
' "${files[@]}"
