# frozen_string_literal: true

Gem::Specification.new do |spec|
  spec.name = "filefairy-sdk"
  spec.version = "1.0.1"
  spec.authors = ["FileFairy Engineering"]
  spec.summary = "Official zero-dependency Ruby client SDK for the FileFairy file conversion API."
  spec.description = "Zero-dependency Ruby SDK using only the Ruby standard library (Net::HTTP, JSON, OpenSSL)."
  spec.homepage = "https://convert.aquilaxk.site"
  spec.license = "Apache-2.0"
  spec.required_ruby_version = ">= 2.6.0"

  spec.files = Dir["lib/**/*.rb", "README.md"]
  spec.require_paths = ["lib"]
end
