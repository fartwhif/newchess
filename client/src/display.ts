import { ORIENTATION } from "./matrix";
import { Util } from "./util";

export class Display {

	static all = ['rook', 'knight', 'bishop', 'queen', 'king', 'pawn', 'blank'];
	static default1 = ['rook', 'knight', 'bishop', 'queen', 'king', 'bishop', 'knight', 'rook'];
	static default2 = ['pawn', 'pawn', 'pawn', 'pawn', 'pawn', 'pawn', 'pawn', 'pawn'];
	static default3 = ['blank', 'blank', 'blank', 'blank', 'blank', 'blank', 'blank', 'blank'];

	static columns = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];

	constructor() {

	}
	reset() {
		this.setRow(8, Display.default1, 'black');
		this.setRow(7, Display.default2, 'black');
		this.setRow(6, Display.default3, '');
		this.setRow(5, Display.default3, '');
		this.setRow(4, Display.default3, '');
		this.setRow(3, Display.default3, '');
		this.setRow(2, Display.default2, 'white');
		this.setRow(1, Display.default1, 'white');
	}

	toggleFullscreen() {
		if (
			!document.fullscreenElement && // alternative standard method
			!(<any>document).mozFullScreenElement &&
			!(<any>document).webkitFullscreenElement &&
			!(<any>document).msFullscreenElement
		) {
			// current working methods
			if (document.documentElement.requestFullscreen) {
				document.documentElement.requestFullscreen();
			} else if ((<any>document).documentElement.msRequestFullscreen) {
				(<any>document).documentElement.msRequestFullscreen();
			} else if ((<any>document).documentElement.mozRequestFullScreen) {
				(<any>document).documentElement.mozRequestFullScreen();
			} else if ((<any>document).documentElement.webkitRequestFullscreen) {
				(<any>document).documentElement.webkitRequestFullscreen(
					(<any>Element).ALLOW_KEYBOARD_INPUT
				);
			}
		} else {
			if (document.exitFullscreen) {
				document.exitFullscreen();
			} else if ((<any>document).msExitFullscreen) {
				(<any>document).msExitFullscreen();
			} else if ((<any>document).mozCancelFullScreen) {
				(<any>document).mozCancelFullScreen();
			} else if ((<any>document).webkitExitFullscreen) {
				(<any>document).webkitExitFullscreen();
			}
		}

	}

	setSelectedText(selectedText: string) {
		(<any>document).jquery("#help_selected").text(selectedText);
	}

	setRow(row: Number, pieces: Array<string>, color: string) {
		for (var i = 0; i < pieces.length; i++) {
			var piece = pieces[i] + ((color == '') ? '' : '-' + color);
			this.setPiece(Display.columns[i] + row, piece);
		}
	}
	recolor(orientation: ORIENTATION) {
		var class1 = '';
		var class2 = '';
		switch (orientation) {
			case ORIENTATION.TOP:
				class1 = 'bg1';
				class2 = 'bg2';
				break;
			case ORIENTATION.BOTTOM:
				class1 = 'bg2';
				class2 = 'bg1';
				break;
			case ORIENTATION.LEFT:
				class1 = 'bg2';
				class2 = 'bg1';
				break;
			case ORIENTATION.RIGHT:
				class1 = 'bg2';
				class2 = 'bg1';
				break;
		}
		for (var y = 0; y < 8; y++) {
			for (var x = 0; x < 8; x++) {
				let coords = Util.NumericToCoords([x, y]);
				var selector = '#' + coords;
				if (((x % 2) + (y % 2)) % 2 == 0) {
					if ($(selector).hasClass(class1)) {
						$(selector).removeClass(class1);
						$(selector).addClass(class2);
					}
				} else {
					if ($(selector).hasClass(class2)) {
						$(selector).removeClass(class2);
						$(selector).addClass(class1);
					}
				}
			}
		}
	}
	setPiece(coords: string, _piece: string) {
		var selector = '#' + coords;
		if ($(selector).hasClass(_piece)) {
			return; //nothing to do
		}
		var color = 'white';
		for (var i = 0; i < Display.all.length; i++) {
			var piece = Display.all[i] + ((Display.all[i] == 'blank') ? '' : '-' + color);
			if ($(selector).hasClass(piece)) {
				$(selector).removeClass(piece);
			}
		}
		var color = 'black';
		for (var i = 0; i < Display.all.length; i++) {
			var piece = Display.all[i] + ((Display.all[i] == 'blank') ? '' : '-' + color);
			if ($(selector).hasClass(piece)) {
				$(selector).removeClass(piece);
			}
		}
		$(selector).addClass(_piece);
	}
	select(coords: string, selected: boolean) {
		if (selected) {
			$('#' + coords).addClass('selected');
		} else {
			$('#' + coords).removeClass('selected');
		}
	}
}