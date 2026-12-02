require 'json'
package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))
Pod::Spec.new do |s|
  s.name = 'PartyStackExpoWorker'
  s.version = package['version']
  s.summary = 'Dedicated Hermes workers with scoped Expo modules'
  s.license = { :type => 'MIT' }
  s.author = 'Valinor Enterprises'
  s.homepage = 'https://github.com/robertf224/party-stack'
  s.platform = :ios, '16.4'
  s.source = { :path => '.' }
  s.static_framework = true
  s.source_files = '*.{mm,swift}'
  s.dependency 'React-RCTAppDelegate'
  s.dependency 'ExpoModulesCore'
  install_modules_dependencies(s)
end
