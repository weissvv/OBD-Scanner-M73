require 'json'

package = JSON.parse(File.read(File.join(__dir__, 'package.json')))

Pod::Spec.new do |s|
  s.name = 'M73BlePlugin'
  s.version = package['version']
  s.summary = package['description']
  s.license = 'MIT'
  s.homepage = 'https://github.com/weissvv/OBD-Scanner-M73'
  s.author = 'weissvv'
  s.source = { :git => 'https://github.com/weissvv/OBD-Scanner-M73.git', :tag => s.version.to_s }
  s.source_files = 'ios/Sources/M73BlePlugin/**/*.swift'
  s.ios.deployment_target = '14.0'
  s.dependency 'Capacitor'
  s.swift_version = '5.9'
  s.frameworks = 'CoreBluetooth', 'AVFoundation', 'UIKit'
end
